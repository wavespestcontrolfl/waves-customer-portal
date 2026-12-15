/**
 * Worker thread for Manatee pixel-turf math so V8 never blocks the main event loop
 * (protects node-cron ticks and HTTP latency).
 */
'use strict';

const { parentPort, workerData } = require('worker_threads');
const model = require('./manatee-turf-model.json');
const { measureParcelPixels } = require('./manatee-pixel-turf-math');

const result = measureParcelPixels({
  rgb: new Uint8Array(workerData.rgbBuffer),
  nir: new Uint8Array(workerData.nirBuffer),
  w: workerData.w,
  h: workerData.h,
  lotRingPx: workerData.lotRingPx,
  neighborHouseRingsPx: workerData.neighborHouseRingsPx,
  pixFt: workerData.pixFt,
  model,
});

parentPort.postMessage(result);
