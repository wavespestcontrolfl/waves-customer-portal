'use strict';

// Building outline for the termite station placement plan (GATE_STATION_PLACEMENT_PLAN):
// the free public footprint around a point, in the same 0..1 frame as the
// property-map satellite image, with the feet each axis covers. The client
// (client/src/lib/stationPlacement.js) places the suggested spots and measures
// the gaps; the limits travel with the outline so there is one home for them.
const { TERMITE } = require('./pricing-engine/constants');
const { buildMetricFrame, latLngToMercator } = require('./roof-imagery-geometry');
const { fetchStarterFootprint } = require('./exclusion-starter-footprint');

// Trelona ATBS label, EPA Reg. No. 499-557: "the maximum interval between any
// two stations does not exceed 20 feet" where the ground is accessible.
const TRELONA_MAX_SPACING_FT = 20;
const FRAME_W = 640;
const FRAME_H = 340;
const MERCATOR_M_PER_PX_AT_ZOOM_0 = (2 * Math.PI * 6378137) / 256;

function propertyMapFrame(lat, lng, zoom) {
  const { x, y } = latLngToMercator(lat, lng);
  const metersPerPx = MERCATOR_M_PER_PX_AT_ZOOM_0 / (2 ** zoom);
  const halfW = (FRAME_W / 2) * metersPerPx;
  const halfH = (FRAME_H / 2) * metersPerPx;
  return buildMetricFrame({ xmin: x - halfW, ymin: y - halfH, xmax: x + halfW, ymax: y + halfH }, FRAME_W, FRAME_H, lat);
}

async function loadStationOutline({ lat, lng, zoom }) {
  const frame = propertyMapFrame(lat, lng, zoom);
  // No county: the FEMA layer covers every county we serve.
  const footprint = await fetchStarterFootprint(lat, lng, null, frame);
  if (!footprint) return { available: false, reason: 'no_outline' };
  return {
    available: true,
    points: footprint.points,
    feetPerNormX: frame.feetPerNormX,
    feetPerNormY: frame.feetPerNormY,
    maxSpacingFt: TRELONA_MAX_SPACING_FT,
    minStations: TERMITE.minStations,
  };
}

module.exports = { loadStationOutline, propertyMapFrame };
