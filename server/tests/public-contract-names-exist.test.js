const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const CONTRACTS_PATH = path.join(REPO_ROOT, 'docs', 'public-route-contracts.md');
const SERVER_DIR = path.join(REPO_ROOT, 'server');

// Explicit historical-note exceptions in docs/public-route-contracts.md ("former GATE_... was removed")
const HISTORICAL_GATES = new Set([
  'GATE_LAWN_REPORT_COPY_V6',
  'GATE_PUBLIC_QUOTE_LAWN_AREA',
]);

// Non-server env/client constants documented in contract examples
const NON_SERVER_CONSTANTS = new Set([
  'VENMO_HANDLE',
  'PAYPAL_ME_HANDLE',
  'LAYOUT_ORDER',
]);

function walkServerSources(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'tests' || ent.name === '__tests__') continue;
      walkServerSources(full, out);
    } else if (/\.(?:js|cjs|mjs)$/.test(ent.name) && !/\.test\./.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('public-contract-names-exist', () => {
  const doc = fs.readFileSync(CONTRACTS_PATH, 'utf8');
  const serverText = walkServerSources(SERVER_DIR).map((f) => fs.readFileSync(f, 'utf8')).join('\n');

  test('every active GATE_* named in docs/public-route-contracts.md still exists in server/', () => {
    const docGates = [...new Set(doc.match(/\bGATE_[A-Z0-9_]+\b/g) || [])].sort();
    const dead = docGates.filter((g) => !HISTORICAL_GATES.has(g) && !serverText.includes(g));
    expect(dead).toEqual([]);
  });

  test('every documented backticked error/contract code in docs/public-route-contracts.md still exists in server/', () => {
    const rawCodes = [...new Set((doc.match(/`[A-Z][A-Z0-9_]{3,}`/g) || []).map((s) => s.slice(1, -1)))];
    const skipWords = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|HTTP|JSON|UUID|HTML|UTF|ASCII|UTC|NULL|TRUE|FALSE|CORS|CSRF|HMAC|SHA|API|URL|URI|SMS|PDF|CSV|PNG|JPEG|SVG|WEBP|STRIPE|TWILIO|SENDGRID|GOOGLE|APPLE|RAILWAY|POSTGRES|DATABASE_URL|NODE_ENV|BASE_URL|PORT|APP_URL)$/;
    const codes = rawCodes.filter((c) => !c.startsWith('GATE_') && !skipWords.test(c) && !NON_SERVER_CONSTANTS.has(c));
    const dead = codes.filter((c) => !serverText.includes(c));
    expect(dead).toEqual([]);
  });

  test('every documented lowercase error code in docs/public-route-contracts.md still exists in server/', () => {
    const re1 = /(?:"code"\s*:\s*"|code\s*[:=]\s*['"`])([a-z][a-z0-9_]{2,})['"`]/g;
    const re2 = /\b[45]\d\d[\s\n]+`([a-z][a-z0-9]*_[a-z0-9_]+)`/g;
    const lowerCodes = [
      ...new Set([
        ...[...doc.matchAll(re1)].map((m) => m[1]),
        ...[...doc.matchAll(re2)].map((m) => m[1]),
      ]),
    ].sort();
    expect(lowerCodes).toContain('add_unavailable');
    const dead = lowerCodes.filter((c) => !serverText.includes(c));
    expect(dead).toEqual([]);
  });
});
