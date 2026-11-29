/**
 * Shared display formatter for customer 2-hour arrival windows alongside
 * planned route arrival times (Phase 1 Shared Arrival Windows).
 *
 * Customer-facing arrival promises are always 2 hours from `window_start`
 * (e.g. `09:00` -> `9:00–11:00 AM`). When the route model supplies
 * `planned_arrival_min` (minutes from midnight ET), drawers show both so staff
 * see the expected arrival time and the customer's 2-hour arrival window side
 * by side without confusing two visits sharing a 9:00 AM arrival window.
 */
const ARRIVAL_WINDOW_MIN = 120;

export function parseHHMMToMin(value) {
  if (!value) return null;
  const match = String(value).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h > 23 || m > 59) return null;
  return h * 60 + m;
}

export function formatMinutes12h(totalMin) {
  if (!Number.isFinite(totalMin)) return null;
  const normalized = ((Math.round(totalMin) % (24 * 60)) + 24 * 60) % (24 * 60);
  const h24 = Math.floor(normalized / 60);
  const m = normalized % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ap = h24 < 12 ? 'AM' : 'PM';
  return `${h12}:${String(m).padStart(2, '0')} ${ap}`;
}

export function formatArrivalWindow2h(windowStart, windowEnd = null) {
  const startMin = parseHHMMToMin(windowStart);
  if (startMin == null) {
    const endMin = parseHHMMToMin(windowEnd);
    return endMin != null ? formatMinutes12h(endMin) : null;
  }
  const endMin = startMin + ARRIVAL_WINDOW_MIN;
  const startLabel = formatMinutes12h(startMin);
  const endLabel = formatMinutes12h(endMin);
  const startAp = startMin < 12 * 60 ? 'AM' : 'PM';
  const endAp = (endMin % (24 * 60)) < 12 * 60 ? 'AM' : 'PM';
  if (startAp === endAp) {
    return `${startLabel.replace(/ (AM|PM)$/, '')}–${endLabel}`;
  }
  return `${startLabel}–${endLabel}`;
}

export function formatWindowWithPlanned({ windowStart, windowEnd = null, plannedArrivalMin = null, compact = false }) {
  const arrivalWindow = formatArrivalWindow2h(windowStart, windowEnd);
  const hasPlanned = plannedArrivalMin != null && Number.isFinite(Number(plannedArrivalMin));
  const plannedLabel = hasPlanned ? formatMinutes12h(Number(plannedArrivalMin)) : null;
  if (plannedLabel && arrivalWindow) {
    return compact
      ? `~${plannedLabel} · ${arrivalWindow}`
      : `Planned ~${plannedLabel} · ${arrivalWindow} window`;
  }
  if (plannedLabel) return compact ? `~${plannedLabel}` : `Planned ~${plannedLabel}`;
  if (arrivalWindow) return compact ? arrivalWindow : `${arrivalWindow} arrival window`;
  return null;
}
