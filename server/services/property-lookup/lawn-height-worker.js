'use strict';

const { parentPort, workerData } = require('worker_threads');
const { measureLawn } = require('./lawn-height-measure');

measureLawn(workerData).then((result) => parentPort.postMessage(result));
