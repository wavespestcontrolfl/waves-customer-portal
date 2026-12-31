// The Jest suites all live in server/. This lets a run from the repo root use the server's own config.
const { workerIdleMemoryLimit, testTimeout } = require('./server/jest.config');

module.exports = { projects: ['<rootDir>/server'], workerIdleMemoryLimit, testTimeout };
