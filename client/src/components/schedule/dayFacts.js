// What a day's list says above its visits, read from that day's /admin/schedule payload.

// Rain over 50% keeps HOLD. Wind over 15 mph is a check, not a hold (owner 2026-10-31, D2;
// ruling 2026-10-29: weather warns, it never holds); the tech judges the wind at the nozzle.
// A missing reading compares false, so it falls through to UNKNOWN.
function sprayStatusOf(rainProbability, windSpeed) {
  if (rainProbability > 50) return 'HOLD';
  if (windSpeed > 15) return 'CHECK WIND';
  return rainProbability == null || windSpeed == null ? 'UNKNOWN' : 'GO';
}

export function dayWeatherOf(day) {
  const weather = day.weather || {};
  const rainProbability = weather.rainProbability ?? weather.rain_probability ?? null;
  const windSpeed = weather.windSpeed ?? weather.wind_speed ?? null;
  return {
    weatherTemp: weather.temp ?? weather.temperature ?? null,
    windSpeed,
    rainProbability,
    sprayStatus: sprayStatusOf(rainProbability, windSpeed),
    // Per-zone NWS rain chances for the zones on the day's board (zoneRain:
    // { zoneSlug: 0-100|null }). Exception-based: only zones at 40% or more
    // surface as chips on the weather bar, amber under 50, alert-red from 50.
    zoneRainAlerts: Object.entries(day.zoneRain || {})
      .filter(([, chance]) => chance != null && chance >= 40)
      .sort(([, a], [, b]) => b - a),
    zoneLabels: day.zoneLabels || {},
  };
}

// "Now + remaining time". Null when no remaining time is known, so nothing reads "ETA now".
export function finishTimeOf(remainingMin) {
  if (!(remainingMin > 0)) return null;
  return new Date(Date.now() + remainingMin * 60000)
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
}
