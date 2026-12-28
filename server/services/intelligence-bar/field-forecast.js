/**
 * The hours ahead for a technician (get_weather_conditions, when: today or tomorrow).
 *
 * Owner 2026-12-26: Waves AI answers "will it rain at 3?" and "how's tomorrow?". It reads the shared hourly reader
 * (weather-forecast.js: National Weather Service first), the one the rain screens use, so the answers agree.
 */
const { getHourlyRainOutlook } = require('../weather-forecast');
const { etDateString, addETDays, etParts } = require('../../utils/datetime-et');

// At or over either one is not good spraying; get_weather_conditions uses the same two for right now.
const SPRAY_WIND_MPH = 15;
const SPRAY_RAIN_PCT = 40;
const FIRST_HOUR = 7;
const LAST_HOUR = 18;

const forecastDay = (when) => etDateString(addETDays(new Date(), when === 'tomorrow' ? 1 : 0));
const clock = (hour) => `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;

// A missing reading is never called good.
function sprayCall({ windMph, rainChance }) {
  if (windMph >= SPRAY_WIND_MPH) return 'too_windy';
  if (rainChance >= SPRAY_RAIN_PCT) return 'rain_likely';
  return windMph == null || rainChance == null ? 'unknown' : 'good';
}

function hourRow(hour) {
  return {
    time: clock(etParts(new Date(hour.startTime)).hour),
    ...(hour.shortForecast ? { forecast: hour.shortForecast } : {}),
    temperature: hour.temperatureF == null ? null : Math.round(hour.temperatureF),
    wind_speed: hour.windMph == null ? null : Math.round(hour.windMph),
    wind_direction: hour.windDirection || null,
    rain_probability: hour.rainChance ?? null,
    ...(hour.hasThunder ? { thunder: true } : {}),
    spray_conditions: sprayCall(hour),
  };
}

async function hoursAhead(when, stop, fallback) {
  const point = stop || fallback;
  const read = await getHourlyRainOutlook(point.latitude, point.longitude);
  if (!read) return { error: 'Could not fetch the forecast' };
  const date = forecastDay(when);
  const thisHour = Math.floor(Date.now() / 3600000) * 3600000;
  const hours = read.filter(({ startTime }) => {
    const at = new Date(startTime);
    const { hour } = etParts(at);
    return at.getTime() >= thisHour && etDateString(at) === date && hour >= FIRST_HOUR && hour <= LAST_HOUR;
  }).map(hourRow);
  const place = { date, location_source: stop ? stop.source : 'service_area_default' };
  return hours.length ? { ...place, hours } : { ...place, hours, message: 'No work hours left in this day\'s forecast.' };
}

module.exports = { hoursAhead, forecastDay, SPRAY_WIND_MPH, SPRAY_RAIN_PCT };
