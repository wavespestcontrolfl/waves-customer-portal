/**
 * Sends the copy of a built script or stylesheet that the client build compressed (client/src/lib/precompressAssets.js)
 * to a browser that reads it. Every other request, and every file with no such copy, goes on to express.static as before.
 *
 * The list is read once, when the server starts: a running server always has the one build it was deployed with.
 */
const fs = require('fs');
const path = require('path');

function compressedFiles(clientBuild) {
  const root = path.join(clientBuild, 'assets');
  if (!fs.existsSync(root)) return new Set();
  return new Set(fs.readdirSync(root, { recursive: true }).filter((name) => name.endsWith('.br'))
    .map((name) => `/assets/${name.slice(0, -3).split(path.sep).join('/')}`));
}

function precompressedAssets(clientBuild) {
  const files = compressedFiles(clientBuild);
  return (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || !files.has(req.path)) return next();
    res.vary('Accept-Encoding');
    if (req.headers.range || !req.acceptsEncodings().includes('br')) return next();
    res.set('Content-Encoding', 'br').type(path.extname(req.path));
    return res.sendFile(`${req.path}.br`, { root: clientBuild, maxAge: '1y', immutable: true }, (err) => {
      if (!err || res.headersSent) return;
      res.removeHeader('Content-Encoding');
      next();
    });
  };
}

module.exports = { precompressedAssets };
