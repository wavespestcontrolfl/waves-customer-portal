'use strict';

// The summer fertilizer ban on lawns, as one warning line for the lawn Complete sheets (owner 2026-12-29: "Yes, a warning that
// doesn't block them"). It shows with the technician's other product warnings off (2026-12-28), and never holds the send.
// June 1 to September 30 in Manatee, Sarasota and Charlotte counties; from April 1 in the City of North Port. An address with no
// county on file is warned for the county dates.

const { fertilizerJurisdictionId, resolveAddressCounty } = require('../config/address-county');

const COUNTIES = ['Manatee', 'Sarasota', 'Charlotte'];
// Nitrogen or phosphorus in the N-P-K of the name, a urea or ammonium, or Chelated Iron Plus, whose label is 12-0-0 and whose name does not say so.
const PRODUCT_PATTERN = '\\b0*[1-9]\\d*-\\d+-\\d+\\b|\\b\\d+-0*[1-9]\\d*-\\d+\\b|\\burea\\b|\\bammonium\\b|\\bchelated iron plus\\b';

/** The warning for one lawn on one day ({ pattern, message }), or null outside the ban. `address`: { city, zip }; `visitDate`: YYYY-MM-DD. */
function nitrogenBanFor({ address, visitDate }) {
  const place = { city: address?.city, zip: address?.zip };
  const county = resolveAddressCounty(place);
  if (county && !COUNTIES.includes(county)) return null;
  const northPort = fertilizerJurisdictionId({ city: place.city, county }) === 'north_port_fl';
  const month = Number(String(visitDate || '').split('-')[1]);
  if (!(month >= (northPort ? 4 : 6) && month <= 9)) return null;
  return { pattern: PRODUCT_PATTERN, message: `Fertilizer ban ${northPort ? 'April' : 'June'} 1 to September 30: no nitrogen or phosphorus on lawns.` };
}

module.exports = { nitrogenBanFor };
