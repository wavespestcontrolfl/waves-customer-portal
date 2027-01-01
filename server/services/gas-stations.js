/**
 * Regular gas near a technician's route, cheapest for the whole trip first (owner 2026-12-24): the price, plus what the extra driving costs.
 *
 * Spends money past Google's free use, so it is behind GATE_GAS_STATIONS and counted in gas_lookups: MONTH_LIMIT a month, under the
 * 1,000 free price lookups. The count is taken before Google is called, and no count means no call. One lookup is two requests: the
 * route's line (Routes, without traffic, at most 10 stops) and the stations along it with their prices (Places Text Search).
 *
 * Google does not allow its names and prices to be stored: they go to the screen and nowhere else.
 */
const db = require('../models/db');
const logger = require('./logger');
const { gasStationsLive } = require('../config/feature-gates');
const { etDateString } = require('../utils/datetime-et');
const { isInServiceAreaBox } = require('./service-area');
const { stopError, bestSlot } = require('./truck-stop-plan');

const MONTH_LIMIT = 900;
const SHOWN = 3;
const TIMEOUT_MS = 6000;
const MAX_LINE_STOPS = 10; // more is a dearer Google price
// What a station costs the day: what the tank needs, and a minute of a technician and a truck.
const DOLLARS_PER_MINUTE = 0.5;
const OLD_PRICE_MS = 7 * 24 * 60 * 60 * 1000;

const mapsKey = () => process.env.GOOGLE_API_KEY || process.env.GOOGLE_MAPS_API_KEY;
const available = () => gasStationsLive() && Boolean(mapsKey());

async function takeLookup(conn, now) {
  const { rows } = await conn.raw(
    `INSERT INTO gas_lookups AS g (month, lookups) VALUES (?, 1)
     ON CONFLICT (month) DO UPDATE SET lookups = g.lookups + 1, updated_at = now() WHERE g.lookups < ?
     RETURNING lookups`,
    [etDateString(now).slice(0, 7), MONTH_LIMIT],
  );
  if (!rows.length) throw stopError('Gas price lookups are used up for this month.');
}

async function ask(url, fieldMask, body) {
  const response = await fetch(url, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': mapsKey(), 'X-Goog-FieldMask': fieldMask },
  });
  if (!response.ok) throw new Error(`Google answered ${response.status}`);
  return response.json();
}

const waypoint = ({ lat, lng }) => ({ location: { latLng: { latitude: Number(lat), longitude: Number(lng) } } });

async function routeLine(day) {
  const data = await ask('https://routes.googleapis.com/directions/v2:computeRoutes', 'routes.polyline.encodedPolyline', {
    origin: waypoint(day.origin), destination: waypoint(day.home), intermediates: day.stops.slice(0, MAX_LINE_STOPS).map(waypoint),
    travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE',
  });
  const line = data.routes?.[0]?.polyline?.encodedPolyline;
  if (!line) throw new Error('Google gave no route line');
  return line;
}

const FIELDS = ['id', 'displayName', 'location', 'businessStatus', 'fuelOptions'].map((field) => `places.${field}`).join(',');
const stationsAlong = async (line) => (await ask('https://places.googleapis.com/v1/places:searchText', FIELDS, {
  textQuery: 'gas station', includedType: 'gas_station', strictTypeFiltering: true, searchAlongRouteParameters: { polyline: { encodedPolyline: line } },
})).places || [];

// Regular only. A price a week old or more is no price.
function regularPrice(place, now) {
  const fuel = (place.fuelOptions?.fuelPrices || []).find((row) => row.type === 'REGULAR_UNLEADED' && row.price?.currencyCode === 'USD');
  const price = Number(fuel?.price?.units || 0) + Number(fuel?.price?.nanos || 0) / 1e9;
  const pricedAt = Date.parse(fuel?.updateTime || '');
  return price > 0 && now.getTime() - pricedAt < OLD_PRICE_MS ? { price, pricedAt: new Date(pricedAt).toISOString() } : null;
}

const gallonsToFill = (tankGallons, percent) => Math.round(tankGallons * (1 - percent / 100));
const costOf = (station, gallons) => station.price * gallons + station.addedMin * DOLLARS_PER_MINUTE;

// Open, and inside the service area: truck-stops.js adds no other.
const canAdd = ({ id, location, businessStatus = 'OPERATIONAL' }) => Boolean(id && location) && businessStatus === 'OPERATIONAL'
  && isInServiceAreaBox(location.latitude, location.longitude);

/** Google's places as at most three stations that fit the day, best first. Those with no price come only when none has one. */
function rankStations(places, day, { now, gallons }) {
  const fits = places.filter(canAdd).map((place) => {
    const at = { lat: place.location.latitude, lng: place.location.longitude };
    const slot = bestSlot(day, { ...at, hours: null });
    return slot && { placeId: place.id, name: place.displayName?.text || 'Gas station', ...at, ...slot, ...(regularPrice(place, now) || { price: null, pricedAt: null }) };
  }).filter(Boolean);
  const priced = fits.filter((station) => station.price);
  return (priced.length ? priced.sort((a, b) => costOf(a, gallons) - costOf(b, gallons)) : fits.sort((a, b) => a.addedMin - b.addedMin)).slice(0, SHOWN);
}

/** `percent`: what is left in the tank. With no reading, or no tank size on the truck's record, there is no fill to price, so Google is not asked. */
async function findStations(day, { percent, tankGallons, now = new Date(), conn = db } = {}) {
  if (!available()) throw stopError('Gas prices are off.', 404);
  if (!(percent > 0)) throw stopError('The gas level did not load. Try again.', 502);
  if (!(tankGallons > 0)) throw stopError('The gas tank size is not on this truck\'s record.', 409);
  const gallons = gallonsToFill(tankGallons, percent);
  await takeLookup(conn, now);
  try {
    return { gallons, stations: rankStations(await stationsAlong(await routeLine(day)), day, { now, gallons }) };
  } catch (err) {
    logger.warn(`[gas-stations] not read: ${err.message}`);
    throw stopError('Gas prices did not load. Try again.', 502);
  }
}

module.exports = { MONTH_LIMIT, ask, available, findStations, mapsKey, waypoint, _test: { rankStations, regularPrice } };
