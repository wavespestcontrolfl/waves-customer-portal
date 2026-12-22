// Jest loads modules with its own loader, not Node's, so it cannot require() a package that ships only ES modules
// (production can: Node 26 supports it). This turns those files into CommonJS for tests only.
const { transformSync } = require('esbuild');

module.exports = {
  process(source, filename) {
    const { code, map } = transformSync(source, {
      format: 'cjs', loader: 'js', target: 'node26', sourcefile: filename, sourcemap: 'external',
    });
    return { code, map };
  },
};
