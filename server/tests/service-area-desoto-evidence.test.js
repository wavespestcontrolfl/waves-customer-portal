/**
 * Owner ruling 2026-09-30: DeSoto County is not served. The shared locality
 * list backs every text-evidence check, and the property-lookup cache hit
 * judges the DeSoto rectangle on the same county/ZIP evidence as a fresh
 * lookup. Fictitious data only.
 */
const fs = require('fs');
const { isInServiceAreaBox, zipFromAddressText } = require('../services/service-area');
const {
  isDesotoLocality, isDesotoZip,
  isPuntaGordaLocality, isPuntaGordaZip, isExcludedLocality, isExcludedZip,
  isPuntaGordaSharedZip, isNotYetServedSharedZip, isSharedExcludedZip, sharedZipNeedsCity,
  isNotYetServedLocality, isNotYetServedZip, NOT_YET_SERVED_LOCALITIES, NOT_YET_SERVED_ZIPS, NOT_YET_SERVED_SHARED_ZIPS,
} = require('../services/excluded-localities');

describe('DeSoto locality list', () => {
  test.each(['Arcadia', 'Lake Suzy', 'Ft. Ogden', 'ft ogden', 'Nocatee', 'Brownville', 'Southeast Arcadia'])(
    '%s is a DeSoto locality', (city) => {
      expect(isDesotoLocality(city)).toBe(true);
    },
  );

  test.each(['Port Charlotte', 'North Port', 'Venice', 'Riverview', 'Sarasota', '', null])(
    '%s is not a DeSoto locality', (city) => {
      expect(isDesotoLocality(city)).toBe(false);
    },
  );

  test('a city with a state / ZIP tail still reads as its town (Punta Gorda, DeSoto)', () => {
    expect(isPuntaGordaLocality('Punta Gorda FL 33982')).toBe(true);
    expect(isPuntaGordaLocality('Punta Gorda, FL 33983-1234')).toBe(true);
    expect(isDesotoLocality('Arcadia FL 34266')).toBe(true);
    expect(isExcludedLocality('Punta Gorda FL 33982')).toBe(true);
    expect(isPuntaGordaLocality('Port Charlotte FL 33983')).toBe(false);
  });

  test('DeSoto ZIPs, ZIP+4 included', () => {
    expect(isDesotoZip('34266')).toBe(true);
    expect(isDesotoZip('34269-1234')).toBe(true);
    expect(isDesotoZip('34286')).toBe(false);
  });
});

// Owner ruling 2026-10-22 ("block punta gorda"): the city is not served even
// though Charlotte County is. City / ZIP text evidence only, no coordinate box.
describe('Punta Gorda excluded locality', () => {
  test.each(['Punta Gorda', 'punta gorda', 'PUNTA  GORDA', 'Punta Gorda Isles', 'Punta Gorda.'])(
    '%s is Punta Gorda', (city) => {
      expect(isPuntaGordaLocality(city)).toBe(true);
      expect(isExcludedLocality(city)).toBe(true);
    },
  );

  test.each(['Port Charlotte', 'Englewood', 'Rotonda West', 'North Port', 'Placida', 'Charlotte Harbor', '', null])(
    '%s is not Punta Gorda itself', (city) => {
      expect(isPuntaGordaLocality(city)).toBe(false);
    },
  );
  test.each(['North Port', 'Venice', 'Sarasota', 'Bradenton', 'Palmetto', 'Parrish', 'Duette', '', null])(
    '%s stays served', (city) => {
      expect(isExcludedLocality(city)).toBe(false);
    },
  );

  test('Punta Gorda-only ZIPs are excluded, ZIP+4 included', () => {
    for (const zip of ['33950', '33951', '33955', '33950-1234']) {
      expect(isPuntaGordaZip(zip)).toBe(true);
      expect(isExcludedZip(zip)).toBe(true);
    }
  });

  test('ZIPs shared with Port Charlotte-area addresses (33980, 33983) are not excluded by ZIP alone', () => {
    for (const zip of ['33980', '33983', '33948', '33952', '34223', '']) {
      expect(isPuntaGordaZip(zip)).toBe(false);
      expect(isExcludedZip(zip)).toBe(false);
    }
  });

  test('the DeSoto helpers are unchanged and the excluded predicates still include DeSoto', () => {
    expect(isExcludedLocality('Arcadia')).toBe(true);
    expect(isExcludedZip('34266')).toBe(true);
    expect(isPuntaGordaLocality('Arcadia')).toBe(false);
  });

  test('there is no Punta Gorda coordinate box: a Punta Gorda point stays decided by county', () => {
    // 26.93, -82.05 is outside the DeSoto rectangle, so the coarse box passes it.
    expect(isInServiceAreaBox(26.93, -82.05)).toBe(true);
  });
});

// Owner ruling 2026-12-17: furthest north served is Palmetto, Parrish, and Duette — all six South Hillsborough towns
// and Hillsborough County are excluded on NOT_YET_SERVED_* while Charlotte County (except Punta Gorda) remains served.
describe('not-yet-served localities (South Hillsborough excluded, owner 2026-12-17)', () => {
  test('South Hillsborough towns, Hillsborough-only ZIPs, and shared ZIP 33598 are configured', () => {
    expect(NOT_YET_SERVED_ZIPS.size).toBe(7);
    expect(NOT_YET_SERVED_SHARED_ZIPS.size).toBe(1);
    expect(NOT_YET_SERVED_LOCALITIES.size).toBe(7);
  });

  test.each([
    'Ruskin', 'Apollo Beach', 'Sun City Center', 'Wimauma', 'Gibsonton', 'Riverview',
    'Riverview, FL 33578', 'Hillsborough County',
  ])('%s is excluded as not yet served', (city) => {
    expect(isNotYetServedLocality(city)).toBe(true);
    expect(isExcludedLocality(city)).toBe(true);
  });

  test.each([
    '33534', '33569', '33570', '33572', '33573', '33578', '33579', '33578-1234',
  ])('South Hillsborough-only ZIP %s is excluded', (zip) => {
    expect(isNotYetServedZip(zip)).toBe(true);
    expect(isExcludedZip(zip)).toBe(true);
  });

  test('shared ZIP 33598 (Wimauma / Duette) is decided by city, not blanket-excluded by ZIP', () => {
    expect(isNotYetServedSharedZip('33598')).toBe(true);
    expect(isSharedExcludedZip('33598')).toBe(true);
    expect(isExcludedZip('33598')).toBe(false);
    expect(isExcludedLocality('Wimauma')).toBe(true);
    expect(isExcludedLocality('Duette')).toBe(false);
    expect(sharedZipNeedsCity('Duette', '33598')).toBe(false);
    expect(sharedZipNeedsCity('Wimauma', '33598')).toBe(false);
    expect(sharedZipNeedsCity('', '33598')).toBe(true);
    expect(sharedZipNeedsCity('Wimauma', '33598', { trustInferred: false })).toBe(true);
    expect(sharedZipNeedsCity('Duette', '33598', { trustInferred: false })).toBe(false);
  });

  test.each([
    'Rotonda', 'Rotonda West', 'rotonda  west', 'Rotunda West', 'Placida', 'Boca Grande',
    'Charlotte Harbor', 'Gulf Cove', 'El Jobean', 'Deep Creek', 'Babcock Ranch',
    'Englewood', 'ENGLEWOOD', 'Port Charlotte', 'port charlotte.', 'North Port', 'Venice',
    'Palmetto', 'Parrish', 'Duette', 'Terra Ceia', 'Ellenton', 'Bradenton',
  ])('%s is served', (city) => {
    expect(isNotYetServedLocality(city)).toBe(false);
    expect(isExcludedLocality(city)).toBe(false);
  });

  test.each([
    '33947', '33946', '33927', '33921', '33981', '33980', '33983', '33982',
    '34223', '34224', '34295', '33938', '33948', '33949', '33952', '33953', '33954', '33947-1234', '34286', '34287',
    '34220', '34221', '34222', '34219', '34250', '34251',
  ])('ZIP %s is served (not on any exclusion list unless it is a Punta Gorda-only ZIP)', (zip) => {
    expect(isNotYetServedZip(zip)).toBe(false);
    expect(isExcludedZip(zip)).toBe(false);
  });

  test('the ZIPs Punta Gorda shares with a served town (33980, 33982, 33983) are served by ZIP alone; the city decides', () => {
    for (const zip of ['33980', '33982', '33983']) {
      expect(isPuntaGordaSharedZip(zip)).toBe(true);
      expect(isPuntaGordaZip(zip)).toBe(false);
      expect(isExcludedZip(zip)).toBe(false);
    }
    expect(isPuntaGordaSharedZip('33950')).toBe(false);
    expect(isExcludedLocality('Punta Gorda')).toBe(true);
    expect(isExcludedZip('33950')).toBe(true);
  });

  test('only DeSoto, Punta Gorda, and South Hillsborough ZIPs of the ZIP_TO_CITY map are excluded or shared', () => {
    const { ZIP_TO_CITY } = require('../utils/zip-to-city');
    const excludedCities = ['punta gorda', 'arcadia', 'ruskin', 'apollo beach', 'sun city center', 'gibsonton', 'riverview'];
    for (const zip of Object.keys(ZIP_TO_CITY)) {
      const city = ZIP_TO_CITY[zip].toLowerCase();
      if (isExcludedZip(zip)) expect(excludedCities).toContain(city);
      else if (isSharedExcludedZip(zip)) expect(['punta gorda', 'port charlotte', 'babcock ranch', 'wimauma']).toContain(city);
      else expect(isExcludedLocality(city)).toBe(false);
    }
  });
});

describe('zipFromAddressText (Codex r5 P2)', () => {
  test.each([
    ['100 Example St, Sarasota, FL 34240, USA', '34240'],
    ['100 Example St, Sarasota FL 34240-1234', '34240'],
    ['100 Example St, Sarasota, Florida 34240', '34240'],
    ['100 Example St, Sarasota 34240', '34240'],
    ['12345 Example Rd, Port Charlotte, FL 33953, United States', '33953'],
  ])('%s -> %s', (text, zip) => {
    expect(zipFromAddressText(text)).toBe(zip);
  });

  test.each(['12345 Example Rd, Port Charlotte, FL', '', null])('no ZIP in %s', (text) => {
    expect(zipFromAddressText(text)).toBeNull();
  });
});

describe('property-lookup cache hit passes area evidence', () => {
  const source = fs.readFileSync(require.resolve('../routes/property-lookup-v2'), 'utf8');

  test('buildSatelliteUrlSet forwards its evidence to isInServiceAreaBox', () => {
    expect(source).toMatch(/function buildSatelliteUrlSet\(lat, lng, areaEvidence = \{\}\)/);
    expect(source).toMatch(/inServiceArea: serviceAreaVerdict\(isInServiceAreaBox\(lat, lng, areaEvidence\), areaEvidence\)/);
  });

  test('the cache-hit result passes the stored county and ZIP', () => {
    expect(source).toMatch(/satellite: buildSatelliteUrlSet\(lat, lng, \{\s*county: record\?\._parcel\?\.county/);
    expect(source).not.toMatch(/satellite: buildSatelliteUrlSet\(lat, lng\)/);
    expect(source).toContain('zipFromAddressText(record?.formattedAddress)');
    expect(source).toContain('zipFromAddressText(row?.normalized_address)');
  });

  test('a served county in the rectangle is in-area only when the evidence is passed', () => {
    // Inside the DeSoto rectangle: the coordinate alone fails closed.
    expect(isInServiceAreaBox(27.05, -82.0)).toBe(false);
    expect(isInServiceAreaBox(27.05, -82.0, { county: 'CHARLOTTE' })).toBe(true);
    expect(isInServiceAreaBox(27.05, -82.0, { county: 'DeSoto' })).toBe(false);
  });
});
