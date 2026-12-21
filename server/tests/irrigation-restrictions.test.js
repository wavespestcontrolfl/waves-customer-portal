/**
 * Restriction policy = the legal ceiling above the watering model. Pins the
 * fail-closed rule: past expiry with nothing newer configured there is NO
 * policy (never a silent 2-day fallback), env JSON overrides the default,
 * malformed input yields null.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const logger = require('../services/logger');
const { currentRestrictionPolicy, resolveRestrictionCounty, DEFAULT_POLICY, _private } = require('../config/irrigation-restrictions');

const IN_FORCE = new Date('2026-08-28T12:00:00Z');
const AFTER = new Date('2026-10-02T12:00:00Z');

describe('currentRestrictionPolicy', () => {
  beforeEach(() => { logger.error.mockClear(); _private._lastLogged.clear(); });

  test('default = SWFWMD Modified Phase III, one day per week through 2026-10-01', () => {
    const p = currentRestrictionPolicy(IN_FORCE, { env: {}, county: 'Manatee' });
    expect(p).toMatchObject({ maxDaysPerWeek: 1, expiresOn: '2026-10-01' });
    expect(p.label).toMatch(/Phase III/);
    expect(DEFAULT_POLICY.maxDaysPerWeek).toBe(1);
  });

  test('last day of the order is still in force; the day after is NOT — null, logged', () => {
    expect(currentRestrictionPolicy(new Date('2026-10-01T23:00:00Z'), { env: {}, county: 'Sarasota' })).not.toBeNull(); // 19:00 ET Oct 1
    expect(currentRestrictionPolicy(AFTER, { env: {}, county: 'Manatee' })).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('expired 2026-10-01'));
    // Once per hour per message, not once per customer / report load.
    currentRestrictionPolicy(AFTER, { env: {}, county: 'Manatee' });
    currentRestrictionPolicy(AFTER, { env: {}, county: 'Sarasota' });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  test('a policy that expires inside the plan week does not cover it → null (the week before 10-01 sends no plan without a successor)', () => {
    // Plan week Mon 09-28 → Sun 10-04 straddles the 10-01 expiry.
    expect(currentRestrictionPolicy(new Date('2026-09-28T12:00:00Z'), { env: {}, county: 'Manatee', horizonEnd: '2026-10-04' })).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('inside the plan week ending 2026-10-04'));
    // The week fully inside the order is fine.
    expect(currentRestrictionPolicy(new Date('2026-09-21T12:00:00Z'), { env: {}, county: 'Manatee', horizonEnd: '2026-09-27' })).toMatchObject({ maxDaysPerWeek: 1 });
    // A successor policy covering the horizon restores plans.
    const env = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, effectiveFrom: '2026-09-28', expiresOn: '2027-12-31', label: 'successor', coverage: 'all', hoursNote: 'before 10 a.m. or after 4 p.m.' }) };
    expect(currentRestrictionPolicy(new Date('2026-09-28T12:00:00Z'), { env, county: 'Manatee', horizonEnd: '2026-10-04' })).toMatchObject({ maxDaysPerWeek: 2 });
    // gh-r24: a policy that does not state its hours is rejected unless it explicitly asserts none.
    const silent = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, effectiveFrom: '2026-09-28', expiresOn: '2027-12-31', label: 'successor', coverage: 'all' }) };
    expect(currentRestrictionPolicy(new Date('2026-09-28T12:00:00Z'), { env: silent, county: 'Manatee', horizonEnd: '2026-10-04' })).toBeNull();
    const noHours = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, effectiveFrom: '2026-09-28', expiresOn: '2027-12-31', label: 'successor', coverage: 'all', noHourRestriction: true }) };
    expect(currentRestrictionPolicy(new Date('2026-09-28T12:00:00Z'), { env: noHours, county: 'Manatee', horizonEnd: '2026-10-04' })).toMatchObject({ maxDaysPerWeek: 2 });
  });

  test('IRRIGATION_RESTRICTION_POLICY env JSON overrides the default', () => {
    const env = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, effectiveFrom: '2026-10-02', expiresOn: '2027-12-31', label: 'SWFWMD year-round rule', hoursNote: 'before 10 a.m. or after 4 p.m.', coverage: { counties: ['Manatee', 'Sarasota'], partial: ['Charlotte'] } }) };
    expect(currentRestrictionPolicy(AFTER, { env, county: 'Manatee' })).toMatchObject({ maxDaysPerWeek: 2, label: 'SWFWMD year-round rule' });
    // Not yet effective → null (no fallback to the default either).
    expect(currentRestrictionPolicy(IN_FORCE, { env, county: 'Manatee' })).toBeNull();
  });

  test('malformed env policy → null (fail closed), never the default', () => {
    expect(currentRestrictionPolicy(IN_FORCE, { env: { IRRIGATION_RESTRICTION_POLICY: '{not json' }, county: 'Manatee' })).toBeNull(); // configured-but-unusable ≠ unset
    expect(currentRestrictionPolicy(IN_FORCE, { env: { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 9, expiresOn: '2027-01-01', coverage: 'all' }) }, county: 'Manatee' })).toBeNull();
    expect(currentRestrictionPolicy(IN_FORCE, { env: { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, expiresOn: 'soon', coverage: 'all' }) }, county: 'Manatee' })).toBeNull();
    // Shape-valid but not a real date, and an inverted range: both fail closed.
    expect(currentRestrictionPolicy(IN_FORCE, { env: { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, expiresOn: '2026-02-31', coverage: 'all' }) }, county: 'Manatee' })).toBeNull();
    expect(currentRestrictionPolicy(IN_FORCE, { env: { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, expiresOn: '2026-99-99', coverage: 'all' }) }, county: 'Manatee' })).toBeNull();
    expect(currentRestrictionPolicy(IN_FORCE, { env: { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, effectiveFrom: '2026-12-01', expiresOn: '2026-09-01', coverage: 'all' }) }, county: 'Manatee' })).toBeNull();
  });
});

describe('allowedHours and noHourRestriction (owner 2026-11-14, watering-time line)', () => {
  beforeEach(() => { logger.error.mockClear(); _private._lastLogged.clear(); });
  const ORDER_HOURS = [{ start: '00:01', end: '04:00' }, { start: '20:00', end: '23:59' }];
  const envWith = (extra) => ({ IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 1, effectiveFrom: '2026-10-02', expiresOn: '2027-03-31', label: 'order', hoursNote: 'on your assigned day, during your area\'s allowed hours', coverage: 'all', ...extra }) });
  const read = (extra) => currentRestrictionPolicy(AFTER, { env: envWith(extra), county: 'Manatee' });

  test('the default policy carries neither field: allowedHours null, noHourRestriction false', () => {
    expect(DEFAULT_POLICY).not.toHaveProperty('allowedHours');
    expect(currentRestrictionPolicy(IN_FORCE, { env: {}, county: 'Manatee' })).toMatchObject({ allowedHours: null, noHourRestriction: false });
  });

  test('well-formed windows come back as a frozen, normalized copy', () => {
    const p = read({ allowedHours: [{ ...ORDER_HOURS[0], note: 'ignored' }, ORDER_HOURS[1]] });
    expect(p.allowedHours).toEqual(ORDER_HOURS);
    expect(Object.isFrozen(p.allowedHours)).toBe(true);
    expect(Object.isFrozen(p.allowedHours[0])).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('noHourRestriction is true only for the boolean true', () => {
    expect(read({ hoursNote: '', noHourRestriction: true })).toMatchObject({ noHourRestriction: true, allowedHours: null });
    expect(read({ noHourRestriction: 'true' })).toMatchObject({ noHourRestriction: false });
  });

  test('a malformed allowedHours reads as absent, keeps the policy valid and logs once', () => {
    const bad = [
      'midnight', {}, [], [{ start: '00:01' }], [{ start: '4am', end: '8pm' }], [{ start: '04:00', end: '00:01' }],
      [{ start: '04:00', end: '04:00' }], [{ start: '00:01', end: '24:00' }], [ORDER_HOURS[0], null], [ORDER_HOURS[0], 'x'],
    ];
    for (const allowedHours of bad) {
      _private._lastLogged.clear();
      logger.error.mockClear();
      const p = read({ allowedHours });
      expect(p).toMatchObject({ maxDaysPerWeek: 1, expiresOn: '2027-03-31', allowedHours: null });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('allowedHours is malformed'));
    }
    // Once per hour, not once per customer.
    _private._lastLogged.clear();
    logger.error.mockClear();
    read({ allowedHours: 'midnight' });
    read({ allowedHours: 'midnight' });
    expect(logger.error).toHaveBeenCalledTimes(1);
    // Malformed allowedHours clears noHourRestriction so hour-dependent copy stays off even if both were configured.
    const malformedWithNoHour = read({ allowedHours: 'midnight', noHourRestriction: true });
    expect(malformedWithNoHour).toMatchObject({ allowedHours: null, allowedHoursMalformed: true, noHourRestriction: false });
  });

  test('every other validation is unchanged: a bad allowedHours does not rescue an invalid policy', () => {
    expect(read({ expiresOn: 'soon', allowedHours: ORDER_HOURS })).toBeNull();
    expect(read({ hoursNote: '', allowedHours: ORDER_HOURS })).toBeNull();
  });
});

describe('jurisdiction', () => {
  test('the default order applies in Manatee and Sarasota; partial Charlotte and unknown county → no policy (fail closed)', () => {
    expect(currentRestrictionPolicy(IN_FORCE, { env: {}, county: 'Sarasota' })).toMatchObject({ maxDaysPerWeek: 1, county: 'Sarasota' });
    expect(currentRestrictionPolicy(IN_FORCE, { env: {}, county: 'Charlotte' })).toBeNull();
    expect(currentRestrictionPolicy(IN_FORCE, { env: {}, county: 'Hillsborough' })).toBeNull();
    expect(currentRestrictionPolicy(IN_FORCE, { env: {} })).toBeNull();
  });

  test('an env policy MUST declare coverage — none → invalid → null; the explicit all marker still needs a known county', () => {
    const none = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, expiresOn: '2027-12-31', label: 'year-round' }) };
    expect(currentRestrictionPolicy(IN_FORCE, { env: none, county: 'Manatee' })).toBeNull();
    const all = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysWeek: 2, maxDaysPerWeek: 2, expiresOn: '2027-12-31', label: 'year-round', coverage: 'all', hoursNote: 'before 10 a.m. or after 4 p.m.' }) };
    expect(currentRestrictionPolicy(IN_FORCE, { env: all, county: 'Charlotte' })).toMatchObject({ maxDaysPerWeek: 2 });
    expect(currentRestrictionPolicy(IN_FORCE, { env: all })).toBeNull();
    const listed = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, expiresOn: '2027-12-31', label: 'x', coverage: { counties: ['Manatee'], partial: ['Charlotte'] }, hoursNote: 'before 10 a.m. or after 4 p.m.' }) };
    expect(currentRestrictionPolicy(IN_FORCE, { env: listed, county: 'Charlotte' })).toBeNull();
    expect(currentRestrictionPolicy(IN_FORCE, { env: listed, county: 'Manatee' })).toMatchObject({ maxDaysPerWeek: 2 });
    // gh-r35: a malformed `partial` (a bare string, a number) must not read as "no partial counties" —
    // the whole policy is invalid, for EVERY county, never a whole-county rule applied to Charlotte.
    for (const partial of ['Charlotte', 7, { Charlotte: true }, ['Charlotte', 3]]) {
      const bad = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, expiresOn: '2027-12-31', label: 'x', coverage: { counties: ['Manatee', 'Charlotte'], partial }, hoursNote: 'before 10 a.m. or after 4 p.m.' }) };
      expect(currentRestrictionPolicy(IN_FORCE, { env: bad, county: 'Charlotte' })).toBeNull();
      expect(currentRestrictionPolicy(IN_FORCE, { env: bad, county: 'Manatee' })).toBeNull();
    }
    const badCounties = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, expiresOn: '2027-12-31', label: 'x', coverage: { counties: 'Manatee' }, hoursNote: 'before 10 a.m. or after 4 p.m.' }) };
    expect(currentRestrictionPolicy(IN_FORCE, { env: badCounties, county: 'Manatee' })).toBeNull();
    // An absent / null partial list is fine (nothing partially covered).
    const noPartial = { IRRIGATION_RESTRICTION_POLICY: JSON.stringify({ maxDaysPerWeek: 2, expiresOn: '2027-12-31', label: 'x', coverage: { counties: ['Manatee'], partial: null }, hoursNote: 'before 10 a.m. or after 4 p.m.' }) };
    expect(currentRestrictionPolicy(IN_FORCE, { env: noPartial, county: 'Manatee' })).toMatchObject({ maxDaysPerWeek: 2 });
  });

  test('resolveRestrictionCounty: turf-profile county first, then whole-county service cities, else null', () => {
    expect(resolveRestrictionCounty({ county: 'sarasota county', city: 'Sarasota' })).toBe('Sarasota'); // normalized
    expect(resolveRestrictionCounty({ county: 'sarasota county', city: 'Bradenton' })).toBe('Manatee'); // conflicting current city wins
    expect(resolveRestrictionCounty({ city: 'Lakewood Ranch' })).toBeNull(); // straddles Manatee/Sarasota
    // ZIP outranks the USPS city: a Lakewood Ranch ZIP resolves even though the city straddles.
    expect(resolveRestrictionCounty({ city: 'Lakewood Ranch', zip: '34202' })).toBe('Manatee');
    expect(resolveRestrictionCounty({ city: 'Lakewood Ranch', zip: '34240' })).toBe('Sarasota');
    // gh-r33: 34243 straddles Manatee/Sarasota (service-area map lists it under both) — neither the tax map
    // nor the USPS city "Sarasota" may decide it; the technician's profile county does, else no plan.
    expect(resolveRestrictionCounty({ city: 'Sarasota', zip: '34243' })).toBe(null);
    expect(resolveRestrictionCounty({ county: 'Manatee', zip: '34243', city: 'Sarasota' })).toBe('Manatee');
    expect(resolveRestrictionCounty({ county: 'Sarasota', zip: '34243' })).toBe('Sarasota');
    expect(resolveRestrictionCounty({ county: 'Sarasota', zip: '34205' })).toBe('Manatee'); // stale profile vs an unambiguous current ZIP
    expect(resolveRestrictionCounty({ city: 'Parrish' })).toBe('Manatee');
    expect(resolveRestrictionCounty({ city: 'North Port' })).toBe('Sarasota');
    expect(resolveRestrictionCounty({ city: 'Englewood' })).toBeNull(); // straddles counties
    // gh-r38: the Sarasota POSTAL city reaches Manatee through shared ZIP 34243 — city alone proves nothing.
    expect(resolveRestrictionCounty({ city: 'Sarasota' })).toBeNull();
    expect(resolveRestrictionCounty({ city: 'Sarasota', zip: '34239' })).toBe('Sarasota'); // an unambiguous ZIP still resolves
    expect(resolveRestrictionCounty({})).toBeNull();
    // A current address that establishes a CONFLICTING county wins over the profile.
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: 'Bradenton', city: 'Port Charlotte' })).toBe('Charlotte');
    // gh-r44: with NO stamped move, a postal-city alias alone never invalidates the profile county —
    // Sarasota → University Park at shared ZIP 34243 keeps the tech's Manatee.
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: 'Sarasota', city: 'University Park', zip: '34243' })).toBe('Manatee');
    expect(resolveRestrictionCounty({ county: 'Sarasota', profileCity: 'Venice', city: 'Englewood' })).toBe('Sarasota');
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: 'Bradenton', city: 'Bradenton' })).toBe('Manatee');
    // No profile city context but the current city maps to a DIFFERENT county → the current city wins.
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: null, city: 'Port Charlotte' })).toBe('Charlotte');
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: null, city: 'Bradenton' })).toBe('Manatee');
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: null, city: 'Englewood' })).toBe('Manatee'); // unmapped city → profile county kept
  });
});

describe('resolveRestrictionCounty covers the whole service area (codex gh-r29)', () => {
  const { resolveRestrictionCounty } = require('../config/irrigation-restrictions');
  const { SERVICE_AREA_COUNTY_ZIPS } = require('../config/county-zips');
  test('a service-area ZIP the tax map omits (Cortez 34215) still resolves; the tax map speaks first for unshared ZIPs', () => {
    expect(resolveRestrictionCounty({ zip: '34215' })).toBe('Manatee');
    expect(resolveRestrictionCounty({ zip: '34216', city: 'Anna Maria' })).toBe('Manatee');
    expect(resolveRestrictionCounty({ zip: '34205', city: 'Sarasota' })).toBe('Manatee'); // tax map over a contradicting city
    expect(SERVICE_AREA_COUNTY_ZIPS.Manatee).toContain('34215');
  });
  test('a ZIP shared across county lines is decided by NO address-level source — tax map and city map included (codex gh-r29/r33)', () => {
    // 34223 (Englewood) sits in both the Sarasota and Charlotte service-area sets and not in the tax map.
    expect(resolveRestrictionCounty({ zip: '34223', city: 'Englewood' })).toBe(null);
    expect(resolveRestrictionCounty({ zip: '34223', city: 'Venice' })).toBe(null); // the city cannot rescue a straddling ZIP
    // 34228 (Longboat Key) files as Sarasota in the tax map but its north end is Manatee's: the tax shortcut must not force it.
    expect(SERVICE_AREA_COUNTY_ZIPS.Manatee).toContain('34228');
    expect(SERVICE_AREA_COUNTY_ZIPS.Sarasota).toContain('34228');
    expect(resolveRestrictionCounty({ zip: '34228', city: 'Longboat Key' })).toBe(null);
    expect(resolveRestrictionCounty({ zip: '34228', city: 'Sarasota' })).toBe(null);
    expect(resolveRestrictionCounty({ county: 'Manatee', zip: '34228', city: 'Longboat Key' })).toBe('Manatee'); // technician's profile county
    // Every shared service-area ZIP behaves the same way.
    const counts = {};
    for (const zips of Object.values(SERVICE_AREA_COUNTY_ZIPS)) for (const z of zips) counts[z] = (counts[z] || 0) + 1;
    for (const [z, n] of Object.entries(counts)) if (n > 1) expect(resolveRestrictionCounty({ zip: z, city: 'Sarasota' })).toBe(null);
  });
});

describe('resolveRestrictionCounty after a KNOWN move (hook P1 on ad0b1ed31)', () => {
  const { resolveRestrictionCounty } = require('../config/irrigation-restrictions');
  test('the old profile county is rejected unless the profile describes the current home; ambiguous new address → null (fail closed)', () => {
    // Old Sarasota profile (no municipality), new address Englewood 34223 (Sarasota/Charlotte shared) → null.
    expect(resolveRestrictionCounty({ county: 'Sarasota', profileCity: null, city: 'Englewood', zip: '34223', homeMoved: true })).toBe(null);
    // Same inputs without a move keep today's behavior (profile county stands).
    expect(resolveRestrictionCounty({ county: 'Sarasota', profileCity: null, city: 'Englewood', zip: '34223' })).toBe('Sarasota');
    // The current address establishing the county wins after a move.
    expect(resolveRestrictionCounty({ county: 'Sarasota', profileCity: null, city: 'Bradenton', zip: '34205', homeMoved: true })).toBe('Manatee');
    // gh-r31: a matching city is NOT proof the profile was rewritten (Englewood straddles the line) → null…
    expect(resolveRestrictionCounty({ county: 'Sarasota', profileCity: 'Englewood', city: 'Englewood', zip: '34223', homeMoved: true, movedAt: '2026-08-20T00:00:00Z' })).toBe(null);
    // gh-r32: …and neither is the profile's row-wide updated_at (an unrelated turf writer bumps it) — the
    // parameter no longer exists; only a re-saved COUNTY (ledger entry) restores trust.
    expect(resolveRestrictionCounty({ county: 'Charlotte', profileCity: 'Englewood', city: 'Englewood', zip: '34223', homeMoved: true, movedAt: '2026-08-20T00:00:00Z', profileUpdatedAt: '2026-08-25T00:00:00Z' })).toBe(null);
    expect(resolveRestrictionCounty({ county: 'Charlotte', profileCity: 'Englewood', city: 'Englewood', zip: '34223', homeMoved: true, movedAt: '2026-08-20T00:00:00Z', countyConfirmed: false })).toBe(null);
    // …a county RE-SAVED after the move is trusted again.
    expect(resolveRestrictionCounty({ county: 'Charlotte', profileCity: 'Englewood', city: 'Englewood', zip: '34223', homeMoved: true, movedAt: '2026-08-20T00:00:00Z', countyConfirmed: true })).toBe('Charlotte');
    // A confirmed county still loses to a current address that contradicts it.
    expect(resolveRestrictionCounty({ county: 'Charlotte', profileCity: 'Englewood', city: 'Bradenton', zip: '34205', homeMoved: true, countyConfirmed: true })).toBe('Manatee');
    // gh-r34: …but a STALE municipality is not a contradiction — Bradenton → Manatee side of Longboat Key 34228, county re-confirmed Manatee.
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: 'Bradenton', city: 'Longboat Key', zip: '34228', homeMoved: true, countyConfirmed: true })).toBe('Manatee');
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: 'Bradenton', city: 'Longboat Key', zip: '34228', homeMoved: true, countyConfirmed: false })).toBe(null);
    expect(resolveRestrictionCounty({ county: 'Manatee', profileCity: 'Bradenton', city: 'Englewood', zip: '34223', homeMoved: true, countyConfirmed: true })).toBe('Manatee');
  });
  test('the ledger entry is written only by a turf-profile save that carries a county (source contract)', () => {
    const fs = require('fs');
    const path = require('path');
    const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin-customer-turf-profile.js'), 'utf8');
    // Same transaction as the profile upsert (the turf fence's trx), never a second one after commit (hook P1 on 45beb0731).
    expect(route).toMatch(/withTurfProfileFence\(db, customerId, async \(trx\) => \{[\s\S]*?\.returning\('\*'\);[\s\S]*?if \(countyConfirmed && requestFresh\) \{\s*await confirmIrrigationFields\(trx, customerId, \[COUNTY_CONFIRMED_FIELD\]\);\s*\}\s*return rows;\s*\}\);/);
    // gh-r33: an EXPLICIT review flag, never payload presence (the form re-sends every loaded field on every save).
    expect(route).toMatch(/const countyConfirmed = \(req\.body \|\| \{\}\)\.county_confirmed === true\s*&& typeof fields\.county === 'string' && !!fields\.county\.trim\(\);/);
    const panel = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'pages', 'admin', 'LawnAssessmentPanel.jsx'), 'utf8');
    expect(panel).toMatch(/county_confirmed: countyTouched/);
    expect(panel).toMatch(/if \(key === "county"\) setCountyTouched\(true\);/);
    expect(route).not.toMatch(/confirmIrrigationFields\(db,/);
    const assessment = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin-lawn-assessment.js'), 'utf8');
    // gh-r41: the auto-capture may confirm the GRASS it observed — never the county.
    expect(assessment).not.toMatch(/COUNTY_CONFIRMED_FIELD/);
  });
});

describe('unrestricted mode (IRRIGATION_RESTRICTION_POLICY=none, owner 2026-12-21)', () => {
  beforeEach(() => { logger.error.mockClear(); _private._lastLogged.clear(); });

  test('disregards all county/date/expiry restrictions when set to none/off/unrestricted or {"unrestricted":true}', () => {
    for (const val of ['none', 'NONE', 'off', 'unrestricted', JSON.stringify({ unrestricted: true })]) {
      const env = { IRRIGATION_RESTRICTION_POLICY: val };
      for (const county of ['Manatee', 'Sarasota', 'Charlotte', null]) {
        const p = currentRestrictionPolicy(new Date('2035-06-15T12:00:00Z'), { env, county, horizonEnd: '2035-06-21' });
        expect(p).toMatchObject({
          unrestricted: true,
          maxDaysPerWeek: 7,
          label: null,
          hoursNote: null,
          expiresOn: null,
          noHourRestriction: true,
          county: county || null,
        });
      }
    }
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('still fails closed on non-unrestricted malformed JSON or arrays', () => {
    expect(currentRestrictionPolicy(IN_FORCE, { env: { IRRIGATION_RESTRICTION_POLICY: '[]' }, county: 'Manatee' })).toBeNull();
    expect(currentRestrictionPolicy(IN_FORCE, { env: { IRRIGATION_RESTRICTION_POLICY: 'not-valid' }, county: 'Manatee' })).toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });

  test('lawn and tree-shrub outlines drop the SWFWMD order tile and allowed-day FAQ wording when IRRIGATION_RESTRICTION_POLICY=none', async () => {
    const { v13WateringOrderTile } = require('../services/lawn-service-outline');
    const { buildTreeShrubOutline } = require('../services/tree-shrub-service-outline');
    const { visualSections } = require('../services/lawn-outline-visual');
    const prev = process.env.IRRIGATION_RESTRICTION_POLICY;
    const makeKit = () => ({
      wateringOrderTile: v13WateringOrderTile,
      detailCopy: { wateringTitle: '', wateringBody: '', mowingTitle: '', mowingBody: '', mowingTiles: [], problemsTitle: '', problemsBody: '', problemTiles: [] },
      makeSection: (key, title, body, bullets, visual) => ({ key, title, body, bullets, visual }),
      productsSection: () => null,
      problemsSection: () => null,
      v13YearVisual: () => ({ months: [], steps: [] }),
      v13MonthLines: () => [],
      fertilizerSetbackTiles: () => [],
    });
    try {
      delete process.env.IRRIGATION_RESTRICTION_POLICY;
      expect(v13WateringOrderTile('manatee_county_fl', new Date('2026-12-21T12:00:00Z'))).not.toBeNull();
      process.env.IRRIGATION_RESTRICTION_POLICY = 'none';
      expect(v13WateringOrderTile('manatee_county_fl', new Date('2026-12-21T12:00:00Z'))).toBeNull();
      expect(v13WateringOrderTile('sarasota_county_fl', new Date('2026-12-21T12:00:00Z'))).toBeNull();
      const faq = visualSections({
        plan: 'months12',
        trackKey: 'st_augustine_9',
        jurisdictionRule: { jurisdiction_id: 'manatee_county_fl' },
        productList: [],
        now: new Date('2026-12-21T12:00:00Z'),
        kit: makeKit(),
        parts: { monthList: () => ({ visual: { months: [] } }), typicalVisit: null, notIncluded: null },
      }).find((s) => s.key === 'faq');
      const waterFaq = faq.visual.items.find((item) => item.q === 'How much should I water?');
      expect(waterFaq.a).toContain('on your next watering day');
      expect(waterFaq.a).not.toMatch(/allowed watering day/i);
      expect(typeof buildTreeShrubOutline).toBe('function');

      const { buildServiceDetailsContent } = require('../services/estimate-service-details');
      const lawnPdf = await buildServiceDetailsContent('lawn_care', {}, { lawnScope: 'one_time', mechanicalOnly: true });
      const pdfText = JSON.stringify(lawnPdf.sections);
      expect(pdfText).toContain('starting between 4 and 6 AM');
      expect(pdfText).not.toMatch(/watering restriction in force|exempt from district watering days|allowed watering days/i);
    } finally {
      if (prev === undefined) delete process.env.IRRIGATION_RESTRICTION_POLICY;
      else process.env.IRRIGATION_RESTRICTION_POLICY = prev;
    }
  });
});
