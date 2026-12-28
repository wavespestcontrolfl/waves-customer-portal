/** The constant-time comparison the machine-auth routes share (link-worker-auth.js, mcp.js, the ingest routes). */
const crypto = require('crypto');

function safeEqual(a, b) {
  if (!a || !b) return false;
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

module.exports = { safeEqual };
