// Packages that ship only ES modules. A package nested inside one of these (parse5's own entities) is covered too.
const ESM_ONLY = ['parse5', 'google-ads-api', 'stream-json', 'stream-chain'];
const inEsmOnly = `/node_modules/(?:${ESM_ONLY.join('|')})/`;

module.exports = {
  transform: {
    [`${inEsmOnly}.+\\.js$`]: '<rootDir>/jest.esm-transform.js',
    '\\.[jt]sx?$': 'babel-jest',
  },
  transformIgnorePatterns: [`^(?!.*${inEsmOnly}).*/node_modules/`],
  // Restart a worker whose heap is over 2 GB when it finishes a test file.
  workerIdleMemoryLimit: '2GB',
  // Every run gets the same limit. The first test in a file also loads the server and the database, which takes longer
  // than Jest's own 5 seconds on a busy GitHub machine.
  testTimeout: 15000,
  // Stops the timers a file left running once the file is over.
  testEnvironment: '<rootDir>/tests/helpers/stops-timers-environment.js',
  setupFiles: ['<rootDir>/tests/helpers/clear-of-midnight.js', '<rootDir>/tests/helpers/no-internet.js'],
  setupFilesAfterEnv: ['<rootDir>/tests/helpers/finish-background-work.js'],
};
