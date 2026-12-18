/**
 * The public-report city allowlist covers the served south-Hillsborough towns
 * (reused from config/locations.js) and still excludes towns Waves does not
 * serve (DeSoto, owner ruling 2026-09-30).
 */
const { safePublicCity, PUBLIC_CITY_ALLOWLIST } = require('../utils/public-report-egress');
const locations = require('../config/locations');

describe('PUBLIC_CITY_ALLOWLIST south Hillsborough exclusion (owner 2026-12-17)', () => {
  test('retired SOUTH_HILLSBOROUGH_CITIES export is removed and unserved towns are omitted from PUBLIC_CITY_ALLOWLIST', () => {
    expect(locations.SOUTH_HILLSBOROUGH_CITIES).toBeUndefined();
    for (const city of ['ruskin', 'apollo beach', 'sun city center', 'wimauma', 'gibsonton', 'riverview']) {
      expect(PUBLIC_CITY_ALLOWLIST.has(city)).toBe(false);
      expect(safePublicCity(city)).toBeNull();
    }
  });

  test('Manatee northern edge (Palmetto, Parrish, Duette) and Sarasota/Charlotte towns still render', () => {
    expect(safePublicCity('palmetto')).toBe('Palmetto');
    expect(safePublicCity('parrish')).toBe('Parrish');
    expect(safePublicCity('duette')).toBe('Duette');
    expect(safePublicCity('venice')).toBe('Venice');
    expect(safePublicCity('Punta Gorda')).toBe('Punta Gorda');
  });

  test('DeSoto towns and free-text values are still omitted', () => {
    for (const city of ['arcadia', 'desoto', 'nocatee', 'Ruskin gate code 1234', 'tampa']) {
      expect(safePublicCity(city)).toBeNull();
    }
  });
});
