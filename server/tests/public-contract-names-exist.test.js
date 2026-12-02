const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const REPO_ROOT = path.resolve(__dirname, '../..');
const CONTRACTS_PATH = path.join(REPO_ROOT, 'docs', 'public-route-contracts.md');
const SERVER_DIR = path.join(REPO_ROOT, 'server');

// Explicit historical-note exceptions in docs/public-route-contracts.md ("former GATE_... was removed")
const HISTORICAL_GATES = new Set([
  'GATE_LAWN_REPORT_COPY_V6',
  'GATE_PUBLIC_QUOTE_LAWN_AREA',
  'GATE_LAWN_REPORT_LEAD',
]);

// Non-server env/client/historical constants documented in contract notes
const NON_SERVER_CONSTANTS = new Set([
  'VENMO_HANDLE',
  'PAYPAL_ME_HANDLE',
  'LAYOUT_ORDER',
  'LAWN_REPORT_V2_NARRATIVE',
  'PUBLIC_POSTHOG_HOST',
  'VITE_POSTHOG_HOST',
  'DAY_FULL',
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

function walkAst(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) {
      for (const x of v) if (x && typeof x.type === 'string') walkAst(x, fn);
    } else if (v && typeof v.type === 'string') {
      walkAst(v, fn);
    }
  }
}

function collectExecutableTokens(files) {
  const tokens = new Set();
  for (const f of files) {
    const txt = fs.readFileSync(f, 'utf8');
    let ast;
    try {
      ast = acorn.parse(txt, { ecmaVersion: 'latest', sourceType: 'script' });
    } catch {
      ast = acorn.parse(txt, { ecmaVersion: 'latest', sourceType: 'module' });
    }
    walkAst(ast, (n) => {
      if (n.type === 'Identifier') tokens.add(n.name);
      else if (n.type === 'Literal' && typeof n.value === 'string') tokens.add(n.value);
      else if (n.type === 'TemplateElement' && n.value && n.value.raw) {
        for (const m of n.value.raw.matchAll(/[A-Za-z0-9_]+/g)) tokens.add(m[0]);
      }
    });
  }
  return tokens;
}

describe('public-contract-names-exist', () => {
  const rawDoc = fs.readFileSync(CONTRACTS_PATH, 'utf8');
  const doc = rawDoc.replace(/([A-Z0-9])_\r?\n\s*([A-Z0-9_]+)/g, '$1_$2');
  const serverTokens = collectExecutableTokens(walkServerSources(SERVER_DIR));

  test('every active GATE_* named in docs/public-route-contracts.md exists as an exact token in server/', () => {
    const docGates = [...new Set(doc.match(/\bGATE_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/g) || [])].sort();
    const dead = docGates.filter((g) => !HISTORICAL_GATES.has(g) && !serverTokens.has(g));
    expect(dead).toEqual([]);
  });

  test('every documented uppercase error/contract code in docs/public-route-contracts.md exists in server/', () => {
    const rawCodes = [...new Set((doc.match(/`[A-Z][A-Z0-9_]{3,}`/g) || []).map((s) => s.slice(1, -1)))];
    const skipWords = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|HTTP|JSON|UUID|HTML|UTF|ASCII|UTC|NULL|TRUE|FALSE|CORS|CSRF|HMAC|SHA|API|URL|URI|SMS|PDF|CSV|PNG|JPEG|SVG|WEBP|STRIPE|TWILIO|SENDGRID|GOOGLE|APPLE|RAILWAY|POSTGRES|DATABASE_URL|NODE_ENV|BASE_URL|PORT|APP_URL)$/;
    const codes = rawCodes.filter((c) => !c.startsWith('GATE_') && !skipWords.test(c) && !NON_SERVER_CONSTANTS.has(c));
    const dead = codes.filter((c) => !serverTokens.has(c));
    expect(dead).toEqual([]);
  });

  test('every documented lowercase error code in docs/public-route-contracts.md exists in server/', () => {
    const re1 = /(?:"code"\s*:\s*"|code\s*[:=]\s*['"`])([a-z][a-z0-9_]{2,})['"`]/g;
    const re2 = /\b[45]\d\d[\s\n]+`([a-z][a-z0-9]*_[a-z0-9_]+)`/g;
    const lowerCodes = [
      ...new Set([
        ...[...doc.matchAll(re1)].map((m) => m[1]),
        ...[...doc.matchAll(re2)].map((m) => m[1]),
      ]),
    ].sort();
    expect(lowerCodes).toContain('add_unavailable');
    const dead = lowerCodes.filter((c) => !serverTokens.has(c));
    expect(dead).toEqual([]);
  });
});
