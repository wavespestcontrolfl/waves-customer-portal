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
};
