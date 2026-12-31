#!/usr/bin/env node
/**
 * Domain-rules gate.
 *
 * Mechanical enforcement for the CLAUDE.md / AGENTS.md hard rules that used to
 * be prose-only. Each rule here has burned us (or will) as a silent drift:
 *
 *   1. anthropic-model-ids — "Never hardcode model IDs." Anthropic model
 *      literals (claude-*) may only appear in server/config/models.js and
 *      server/services/llm/deep.js. Everything else imports a tier
 *      (DEEP / FLAGSHIP / WORKHORSE / FAST / VOICE / VISION), so a model
 *      swap stays an env-var flip, never a code hunt. (Cross-provider
 *      OpenAI/Gemini defaults are intentionally NOT gated here: per-service
 *      models are a documented exception — see call-recording-processor.)
 *
 *   2. deep-via-helper — "Every DEEP call site MUST go through
 *      server/services/llm/deep.js (createDeepMessage)." fable-5 emits
 *      thinking blocks ahead of the text block and can refuse benign
 *      pesticide-adjacent content; the helper strips/retries in one place.
 *      Any file referencing MODELS.DEEP without the helper is a latent
 *      content[0].text parsing bug.
 *
 *   3. square-processor — "Stripe is the payment processor. Square is
 *      fully phased out." Payment-processor patterns only — this codebase
 *      says "square feet" constantly, so the bare word is NOT flagged.
 *      Legacy import migrations/scripts are outside the scan scope.
 *
 *   4. banned-vendors — "All automation and site infra is native." No
 *      Zapier / Make (make.com, Integromat, MAKE_* env keys — the bare word
 *      "Make" is English and can't be flagged) / Elementor / NitroPack /
 *      RankMath in portal code.
 *
 *   5. agents-md-budget — AGENTS.md stays under 26 KB. Codex silently
 *      truncates the cumulative instruction chain (~/.codex/AGENTS.md + repo
 *      AGENTS.md) at 32 KiB (DEFAULT_PROJECT_DOC_MAX_BYTES in the Codex CLI),
 *      so leaving ~6 KB for global rules keeps every rule loaded by the
 *      pre-push audit and the @codex bot. The file once reached 114 KB with
 *      70% never loaded.
 *
 *   6. claude-md-budget — CLAUDE.md stays under 24 KB. It loads whole into
 *      every Claude Code session, so each byte is paid by every lane. It
 *      once reached 197 KB, 171 KB of it per-gate env documentation that
 *      now lives in docs/gates-and-env.md and is read on demand.
 *
 *   7. gate-index — docs/gate-index.md is exactly what
 *      scripts/generate-gate-index.js writes from the code: one line per
 *      GATE_* variable the code reads, with its reader files. A lookup by
 *      name never comes back empty for a gate that exists, and never names
 *      a reader that is gone. Fix: `npm run gates:index`. On Railway the
 *      rule only warns: a PR that was green before the rule landed must not
 *      block a production deploy.
 *
 *   8. gate-catalogue — every GATE_* in docs/gate-index.md has a header line
 *      in server/config/feature-gates.js (` *   GATE_X=true (what it does)`),
 *      so Settings → Advanced → Features shows what it does and its switch
 *      can flip it (owner 2026-11-06). The gates that had no line on that
 *      date are listed in scripts/gate-catalogue-baseline.json; the list may
 *      only shrink: remove a name once its line exists. Warning only on
 *      Railway, like rule 7.
 *
 *   9. no-client-server-timezone-import — client/src must use
 *      client/src/lib/timezone.js and never import server/utils/datetime-et or
 *      server/utils/* into the Vite bundle.
 *
 *  10. no-style-system-mixing — never mix components/ui primitives (Tier 1 V2)
 *      with the legacy inline D palette (`const D = { ... }`) in one React
 *      file (CLAUDE.md rule 4).
 *
 *  11. retired-company-name — company name is "Waves Pest Control" (never
 *      "Waves Pest Control & Lawn Care" or "Waves Lawn & Pest") in runtime
 *      code, copy, and prompts. Detector/voice-ban files are allowlisted.
 *
 *  12. no-direct-node-cron — every server cron must import
 *      server/utils/scheduled-cron.js (which enforces `America/New_York`
 *      timezone and missed-tick recovery) rather than importing `node-cron`.
 *
 *  13. no-virtual-mock-real-module — `jest.mock`/`jest.doMock` options must be
 *      inline object literals, and `{ virtual: true }` is forbidden when the
 *      module resolves to a real module on disk (warmed Jest workers bypass it).
 *
 *  14. no-muted-tests — unconditional `.skip`/`.only`/`.todo`, `xit`/`xtest`/
 *      `xdescribe`/`fdescribe`/`ftest`, unshadowed `fit()`, computed `test[...]`
 *      access, and `test`/`describe` destructuring are forbidden (zero bypass;
 *      dynamic conditional DB/env skips like `SKIP ? describe.skip : describe`
 *      stay allowed).
 *
 *  15. no-feature-gates-mock — shrink-only baseline (`server/tests/fixtures/test-guard-baselines.json`);
 *      new test files must set `process.env.GATE_*` instead of mocking
 *      `server/config/feature-gates`.
 *
 *  16. no-source-char-slice-guard — shrink-only baseline; new test files must
 *      test behavior instead of reading production source via `readFileSync`
 *      and slicing it with `indexOf`/`lastIndexOf`/`slice`/`substring`.
 *
 *  17. no-new-cron-schedule — shrink-only baseline (`server/tests/fixtures/ai-fence-baselines.json`,
 *      owner 2026-12-06 "fence now"); no new `cron.schedule()` polling loops
 *      without owner sign-off.
 *
 *  18. no-new-internals-export — shrink-only baseline (`server/tests/fixtures/ai-fence-baselines.json`);
 *      no new files exporting `_internals` (test public module contracts instead).
 *
 *  19. no-dead-bell-wire — pure-AST bell wiring check (`scripts/lib/dead-bell-guards.js`,
 *      shrink-only baseline `server/tests/fixtures/dead-bell-wire-baseline.json`,
 *      owner 2026-12-15 Phase 1): rejects dynamic/unregistered trigger keys or
 *      categories, policy/registry mismatches, and `needs-you` raiseAdminAlert
 *      calls silenced by default under `GATE_ADMIN_BELL_POLICY`.
 *
 *  20. no-unwrapped-paid-sdk — pure-AST static tripwire (`scripts/lib/paid-sdk-guards.js`,
 *      shrink-only baseline `server/tests/fixtures/paid-sdk-baseline.json`,
 *      owner 2026-12-15 Phase 1): blocks new runtime `server/` imports of paid AI SDKs
 *      (`@anthropic-ai/sdk`, `openai`, `@google/genai`, `@google/generative-ai`) or raw
 *      provider URLs outside `server/services/llm/`.
 *
 *  21. no-direct-visit-move — pure-AST guard (`scripts/lib/direct-visit-move-guards.js`,
 *      shrink-only baseline `server/tests/fixtures/direct-visit-move-baseline.json`,
 *      owner 2026-12-15 Phase 1): blocks new direct `scheduled_services` date/window
 *      updates, dynamic/spread update payloads, and raw SQL slot updates across all
 *      runtime `server/` files (including pinning update counts in canonical writers).
 *
 *  22. design-log-closed — docs/design/DECISIONS.md takes no entry dated
 *      2026-12-24 or later; each new decision is its own file in
 *      docs/design/decisions/, so two PRs that add one never conflict.
 *      Warning only on Railway, like rule 7.
 *
 *  23. no-reloading-admin-link — a plain <a href="/admin/..."> reloads the whole
 *      app. Use components/admin/AdminLink.jsx, or target="_blank" for a new
 *      tab. An address computed elsewhere (href={link}) is not seen.
 *
 *  24. close-is-an-x — a button that shows the word Close, always or in one
 *      state ({open ? 'Close' : 'Edit'}). Use CloseButton or DialogHeader
 *      onClose (owner 2026-12-26). A word held in a variable is not seen.
 *
 *  25. doc-references — a current doc names a file, GATE_*, /api route or linked
 *      doc that is not in the code (`scripts/doc-references.js`, shrink-only
 *      baseline `scripts/doc-references-baseline.json`). Correct the doc in the
 *      PR that removes the thing. Not run on Railway.
 *
 *  26. no-missing-export — a name taken from a relative `require` that the
 *      module does not export (`scripts/lib/missing-export-guards.js`, shrink-only
 *      baseline `server/tests/fixtures/missing-export-baseline.json`). A mock
 *      that invents the name keeps the tests green (issue #12119).
 *
 *  27. staff-choices-are-switches — no checkbox or radio input, and no
 *      role="checkbox", on a staff screen (owner 2026-12-30). Customer and
 *      applicant pages are allowlisted. A type held in a variable is not seen.
 *
 * Scope: runtime server/ + client/src (.js/.jsx/.ts/.tsx) for rules 1–4, 9–12,
 * 17–21, 23, 24, 27; runtime server/ for rule 26; server/tests/ and client/src/ `*.test.*` for rules 13–16.
 *
 * Run: `node scripts/check-domain-rules.js` or `npm run check:domain-rules`.
 * Exit code 0 = clean, 1 = violations found.
 * Runs in Railway `prebuild` and the CI gates job.
 */

const fs = require('fs');
const path = require('path');
const { parse: babelParse } = require('@babel/parser');
const {
  TEST_FILE_NAME_RX,
  checkMutedTestsInSource,
  checkFeatureGatesMockInSource,
  checkSourceCharSliceInSource,
  loadBaseline: loadTestGuardBaseline,
  reportTestGuardViolations,
} = require('./lib/test-guards');
const {
  checkCronSchedulesInSource,
  checkInternalsExportInSource,
  loadAiFenceBaseline,
  reportAiFenceViolations,
  reportStaleAiFenceBaseline,
} = require('./lib/ai-fences');
const {
  loadBellCatalog,
  checkBellRegistryConsistency,
  checkDeadBellWiresInSource,
  loadDeadBellBaseline,
  reportDeadBellViolations,
  reportStaleDeadBellBaseline,
} = require('./lib/dead-bell-guards');
const {
  loadPaidSdkBaseline,
  checkPaidSdkInSource,
  reportPaidSdkViolations,
  reportStalePaidSdkBaseline,
} = require('./lib/paid-sdk-guards');
const {
  loadDirectVisitMoveBaseline,
  checkDirectVisitMovesInSource,
  reportDirectVisitMoveViolations,
  reportStaleDirectVisitMoveBaseline,
} = require('./lib/direct-visit-move-guards');
const {
  emptyScanned: emptyPrelaunchScanned,
  loadPrelaunchFenceBaseline,
  checkDirectVisitStatusInSource,
  checkDuplicateStopDurationsInSource,
  checkClientUiHygieneInSource,
  reportPrelaunchFenceViolations,
  reportStalePrelaunchFenceBaseline,
} = require('./lib/prelaunch-fences');
const { reportMissingExports } = require('./lib/missing-export-guards');

// =========================================================================
// What to scan
// =========================================================================
const ROOT = path.join(__dirname, '..');
const SCAN_DIRS = [
  path.join(ROOT, 'server'),
  path.join(ROOT, 'client/src'),
];
const TEST_SCAN_DIRS = [
  path.join(ROOT, 'server/tests'),
  path.join(ROOT, 'client/src'),
];
const SCAN_FILES = [
  path.join(ROOT, 'server/scripts/run-seo-pipeline-worker.js'),
];
const EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx']);
const EXCLUDE_PATTERNS = [
  /\.test\.[jt]sx?$/,
  /__mocks__/,
  /node_modules/,
  // Non-runtime server subtrees: assertions pin model IDs, migrations and
  // import scripts carry Square-era history.
  /server\/tests\//,
  /server\/scripts\//,
  /server\/contract-tests\//,
  /server\/fixtures\//,
  /server\/models\/migrations\//,
  /server\/models\/seeds\//,
];

const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');

// =========================================================================
// Shared regex & AST helpers
// =========================================================================
// Model-ID shapes only ("claude-" + family or version), so prose like
// "Claude-powered" or the claude-api skill name never false-positives.
const ANTHROPIC_MODEL_ID = /claude-(fable|mythos|opus|sonnet|haiku|instant|[0-9])[\w.-]*/gi;
// All the ways the DEEP tier gets imported — MODELS.DEEP, a direct
// require('...config/models').DEEP, or destructuring { DEEP } from the
// registry (agronomic-wiki.js uses the direct-require form).
const DEEP_TIER_REFS = [
  /MODELS\.DEEP\b/,
  /models(?:\.js)?['"`]\s*\)\s*\.DEEP\b/,
  /\{[^}]*\bDEEP\b[^}]*\}\s*=\s*require\(\s*['"][^'"]*models/,
];
const DEEP_HELPER_REF = /createDeepMessage|llm\/deep/;
const SQUARE_PATTERNS = [
  /squareup/gi,
  /square_(customer|payment|invoice|order|location|token|txn|checkout)/gi,
  /SQUARE_[A-Z][A-Z_]+/g,
  /\bSquare (API|SDK|webhook|checkout|terminal|POS|payment)/gi,
  // SDK usage: require('square') / import ... from 'square' / SquareClient.
  /require\(\s*['"]square['"]\s*\)/gi,
  /from\s+['"]square['"]/gi,
  /\bSquareClient\b/g,
];
// Bare "Make" (the vendor) is not greppable — it's an English word — so the
// vendor is caught via its domain, its old name, and its env-key shapes.
const BANNED_VENDOR_NAMES = /\b(zapier|elementor|nitropack|rankmath|integromat|make\.com)\b/gi;
const BANNED_VENDOR_ENV_KEYS = /\bMAKE_(?:WEBHOOK|API|SCENARIO)[A-Z_]*\b/g;

const SERVER_TIMEZONE_SPEC_RX = /(?:^|\/)(?:datetime-et(?:\.[cm]?js)?|server\/utils(?:\/|$))/;
const COMPONENTS_UI_SPEC_RX = /(?:^|\/)components\/ui(?:\/|$)/;
const UI_IMPORT_PRECHECK_RX = /['"`][^'"`]*\/ui(?:['"`/])/;
const RELATIVE_SPEC_PRECHECK_RX = /['"`](\.\.?(?:\/[^'"`]*)?)['"`]/g;
const RETIRED_COMPANY_NAME_RX = /\bWaves\s+(?:Pest\s+Control\s*(?:&|&amp;)\s*Lawn\s+Care|Lawn\s*(?:&|&amp;)\s*Pest)\b/i;

function matchLines(src, regex) {
  const hits = [];
  const lines = src.split('\n');
  lines.forEach((text, i) => {
    regex.lastIndex = 0;
    const m = regex.exec(text);
    if (m) hits.push({ line: i + 1, excerpt: text.trim().slice(0, 120) });
  });
  return hits;
}

function lineExcerpt(lines, lineNum) {
  return (lines[(lineNum || 1) - 1] || '').trim().slice(0, 120);
}

function parseAst(src, filePath = '') {
  const ext = path.extname(filePath).toLowerCase();
  const plugins = ext === '.ts' ? ['typescript'] : ext === '.tsx' ? ['jsx', 'typescript'] : ['jsx'];
  try {
    return babelParse(src, { sourceType: 'unambiguous', plugins });
  } catch {
    return null;
  }
}

const SKIP_AST_KEYS = new Set([
  'loc', 'start', 'end', 'tokens', 'comments', 'extra',
  'leadingComments', 'trailingComments', 'innerComments',
]);

function walkAst(node, visit, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkAst(child, visit, parent);
    return;
  }
  if (node.type && visit(node, parent) === false) return;
  for (const key of Object.keys(node)) {
    if (SKIP_AST_KEYS.has(key)) continue;
    const val = node[key];
    if (val && typeof val === 'object') walkAst(val, visit, node.type ? node : parent);
  }
}

function staticStringValue(node) {
  if (!node) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((q) => (q.value.cooked ?? q.value.raw)).join('');
  }
  return null;
}

function propKeyName(prop) {
  if (!prop || !prop.key) return null;
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'NumericLiteral') return String(prop.key.value);
  return staticStringValue(prop.key);
}

function isCallLike(node) {
  return Boolean(node && (node.type === 'CallExpression' || node.type === 'OptionalCallExpression'));
}

function isMemberLike(node) {
  return Boolean(node && (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression'));
}

function memberPropName(node) {
  if (!isMemberLike(node)) return null;
  return propKeyName({ key: node.property, computed: node.computed });
}

function isNamedProp(node, name) {
  return memberPropName(node) === name;
}

function moduleSpecFromNode(node) {
  if (!node) return null;
  if (
    (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
    && node.source && node.source.type === 'StringLiteral'
  ) {
    return node.source.value;
  }
  if (isCallLike(node) && node.arguments.length >= 1) {
    const isRequire = node.callee.type === 'Identifier' && node.callee.name === 'require';
    const isDynamicImport = node.callee.type === 'Import';
    if (isRequire || isDynamicImport) return staticStringValue(node.arguments[0]);
  }
  return null;
}

function isObjectOrFrozenObject(init) {
  if (!init) return false;
  if (init.type === 'ObjectExpression') return true;
  return Boolean(
    init.type === 'CallExpression'
    && init.callee?.type === 'MemberExpression'
    && init.callee.object?.type === 'Identifier' && init.callee.object.name === 'Object'
    && isNamedProp(init.callee, 'freeze')
    && init.arguments[0]?.type === 'ObjectExpression',
  );
}

// =========================================================================
// AST rule checkers (rules 9–13)
// =========================================================================

function checkClientServerTimezoneImport(file, src, ast) {
  if (!src.includes('datetime-et') && !src.includes('server/utils')) return [];
  const lines = src.split('\n');
  if (!ast) {
    return matchLines(src, /(?:from\s+|require\s*\(\s*|import\s*\(\s*)['"`][^'"`]*(?:datetime-et|server\/utils)[^'"`]*['"`]/);
  }
  const hits = [];
  walkAst(ast, (node) => {
    const spec = moduleSpecFromNode(node);
    if (spec && SERVER_TIMEZONE_SPEC_RX.test(spec)) {
      const line = node.loc?.start?.line || 1;
      hits.push({ line, excerpt: lineExcerpt(lines, line) });
    }
  });
  return hits;
}

function resolvesToComponentsUi(relPath, spec) {
  if (!spec) return false;
  if (COMPONENTS_UI_SPEC_RX.test(spec)) return true;
  if (spec !== '.' && spec !== '..' && !spec.startsWith('./') && !spec.startsWith('../')) return false;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec));
  return COMPONENTS_UI_SPEC_RX.test(resolved);
}

function mayImportComponentsUi(relPath, src) {
  if (UI_IMPORT_PRECHECK_RX.test(src)) return true;
  if (!COMPONENTS_UI_SPEC_RX.test(relPath)) return false;
  RELATIVE_SPEC_PRECHECK_RX.lastIndex = 0;
  let m;
  while ((m = RELATIVE_SPEC_PRECHECK_RX.exec(src)) !== null) {
    if (resolvesToComponentsUi(relPath, m[1])) return true;
  }
  return false;
}

function checkStyleSystemMixing(file, src, ast) {
  if (!mayImportComponentsUi(file, src) || !/\bD\b/.test(src)) return [];
  const lines = src.split('\n');
  if (!ast) {
    return /\bconst\s+D\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/.test(src)
      ? matchLines(src, /\bconst\s+D\s*=/)
      : [];
  }
  let hasUiImport = false;
  let dNode = null;
  walkAst(ast, (node) => {
    const spec = moduleSpecFromNode(node);
    if (spec && resolvesToComponentsUi(file, spec)) hasUiImport = true;
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === 'D' && isObjectOrFrozenObject(node.init)) {
      if (!dNode) dNode = node;
    }
    if (node.type === 'ImportSpecifier' && node.local?.name === 'D') {
      if (!dNode) dNode = node;
    }
  });
  if (!hasUiImport || !dNode) return [];
  const line = dNode.loc?.start?.line || 1;
  return [{ line, excerpt: lineExcerpt(lines, line) }];
}

function checkRetiredCompanyName(file, src, ast) {
  if (!RETIRED_COMPANY_NAME_RX.test(src)) return [];
  const lines = src.split('\n');
  if (!ast) return matchLines(src, RETIRED_COMPANY_NAME_RX);
  const hits = [];
  const seenLines = new Set();
  const globalRx = new RegExp(RETIRED_COMPANY_NAME_RX.source, 'gi');
  const record = (text, startLine) => {
    if (!text || !RETIRED_COMPANY_NAME_RX.test(text)) return;
    globalRx.lastIndex = 0;
    let m;
    while ((m = globalRx.exec(text)) !== null) {
      const lineOffset = text.slice(0, m.index).split('\n').length - 1;
      const line = (startLine || 1) + lineOffset;
      if (!seenLines.has(line)) {
        seenLines.add(line);
        hits.push({ line, excerpt: lineExcerpt(lines, line) });
      }
    }
  };
  walkAst(ast, (node) => {
    if (node.type === 'StringLiteral') record(node.value, node.loc?.start?.line);
    else if (node.type === 'TemplateElement') record(node.value?.cooked ?? node.value?.raw, node.loc?.start?.line);
    else if (node.type === 'JSXText') record(node.value, node.loc?.start?.line);
  });
  return hits;
}

function jsxAttribute(node, name) {
  const attribute = node.attributes.find((item) => item.name?.name === name);
  const value = attribute?.value;
  return value?.type === 'JSXExpressionContainer' ? value.expression : value;
}

function checkReloadingAdminLink(file, src, ast) {
  if (!ast) return [];
  const lines = src.split('\n');
  const hits = [];
  walkAst(ast, (node) => {
    if (node.type !== 'JSXOpeningElement' || node.name.name !== 'a') return;
    const href = jsxAttribute(node, 'href');
    const start = href?.type === 'TemplateLiteral' ? href.quasis[0].value.raw : href?.value;
    if (!/^\/admin(?:[/?#]|$)/.test(start || '') || jsxAttribute(node, 'target')?.value === '_blank') return;
    const { line } = node.loc.start;
    hits.push({ line, excerpt: lineExcerpt(lines, line) });
  });
  return hits;
}

const UNKNOWN_TEXT = ['\u2026']; // {name}: some text, but not known here
// Hidden at every width: max-md:sr-only and md:not-sr-only still show the text on some screens.
const isScreenReaderOnly = (node) => {
  const classes = String(jsxAttribute(node.openingElement, 'className')?.value || '').split(/\s+/);
  return classes.includes('sr-only') && !classes.some((name) => name.endsWith('not-sr-only'));
};
const joinedLabels = (children) => children.reduce(
  (starts, child) => [...new Set(starts.flatMap((start) => shownLabels(child).map((end) => start + end)))],
  [''],
);

// Every label a node can show, one for each state of {a ? 'x' : 'y'} and {a && 'x'}.
// Two conditions in one label count as independent: write such a label as one string.
const LABELS_BY_TYPE = {
  JSXText: (node) => [node.value],
  StringLiteral: (node) => [node.value],
  NullLiteral: () => [''],
  BooleanLiteral: () => [''],
  JSXEmptyExpression: () => [''],
  JSXElement: (node) => (isScreenReaderOnly(node) ? [''] : joinedLabels(node.children)),
  JSXFragment: (node) => joinedLabels(node.children),
  JSXExpressionContainer: (node) => shownLabels(node.expression),
  ConditionalExpression: (node) => [...shownLabels(node.consequent), ...shownLabels(node.alternate)],
  LogicalExpression: (node) => [...(node.operator === '&&' ? [''] : shownLabels(node.left).filter(Boolean)), ...shownLabels(node.right)],
};

function shownLabels(node) {
  return LABELS_BY_TYPE[node.type]?.(node) || UNKNOWN_TEXT;
}

function checkCloseWord(file, src, ast) {
  if (!ast) return [];
  const lines = src.split('\n');
  const hits = [];
  walkAst(ast, (node) => {
    if (node.type !== 'JSXElement' || !/button$/i.test(node.openingElement.name.name || '')) return;
    if (!shownLabels(node).some((label) => label.trim() === 'Close')) return;
    const { line } = node.loc.start;
    hits.push({ line, excerpt: lineExcerpt(lines, line) });
  });
  return hits;
}

// The values a JSX attribute can take, as far as the page says: a plain string, or the strings of an expression.
function jsxAttrStrings(attr) {
  const strings = [];
  if (attr.value) walkAst(attr.value, (node) => { if (typeof node.value === 'string') strings.push(node.value); });
  return strings;
}

const BOX_KINDS = new Set(['checkbox', 'radio']);
function checkStaffBoxes(file, src, ast) {
  if (!ast) return [];
  const lines = src.split('\n');
  const hits = [];
  walkAst(ast, (node) => {
    if (node.type !== 'JSXOpeningElement') return;
    const strings = (name) => node.attributes.filter((attr) => attr.name?.name === name).flatMap(jsxAttrStrings);
    const box = (node.name.name === 'input' && strings('type').some((type) => BOX_KINDS.has(type))) || strings('role').includes('checkbox');
    if (!box) return;
    const { line } = node.loc.start;
    hits.push({ line, excerpt: lineExcerpt(lines, line) });
  });
  return hits;
}

function isNodeCronSpec(spec) {
  return typeof spec === 'string' && (spec === 'node-cron' || spec.startsWith('node-cron/'));
}

function checkDirectNodeCron(file, src, ast) {
  if (!src.includes('node-cron')) return [];
  const lines = src.split('\n');
  if (!ast) return matchLines(src, /['"`]node-cron(?:\/[^'"`]*)?['"`]/);
  const hits = [];
  const seenLines = new Set();
  walkAst(ast, (node) => {
    if (!isNodeCronSpec(moduleSpecFromNode(node))) return;
    const line = node.loc?.start?.line || 1;
    if (seenLines.has(line)) return;
    seenLines.add(line);
    hits.push({ line, excerpt: lineExcerpt(lines, line) });
  });
  return hits;
}

const RELATIVE_RESOLVE_EXTS = ['', '.js', '.jsx', '.ts', '.tsx', '.cjs', '.mjs', '.json'];

function relativeModuleExists(spec, fromFile) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const ext of RELATIVE_RESOLVE_EXTS) {
    const candidate = `${base}${ext}`;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return true;
  }
  for (const ext of RELATIVE_RESOLVE_EXTS.slice(1)) {
    const candidate = path.join(base, `index${ext}`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return true;
  }
  return false;
}

function moduleExistsOnDisk(spec, fromFile) {
  const isRelative = spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';
  if (isRelative && relativeModuleExists(spec, fromFile)) return true;
  const paths = isRelative
    ? [path.dirname(fromFile)]
    : [path.dirname(fromFile), path.join(ROOT, 'server'), ROOT];
  try {
    require.resolve(spec, { paths });
    return true;
  } catch {
    return false;
  }
}

function isNullishOrVoidNode(node) {
  if (!node || node.type === 'NullLiteral') return true;
  if (node.type === 'Identifier' && node.name === 'undefined') return true;
  return node.type === 'UnaryExpression' && node.operator === 'void';
}

function validateInlineMockOptions(optsNode, specNode, file, resolver) {
  const dynSpec = staticStringValue(specNode) || '<dynamic>';
  if (isNullishOrVoidNode(optsNode)) return null;
  if (optsNode.type !== 'ObjectExpression') {
    return { spec: dynSpec, reason: 'non-literal options passed to jest.mock/jest.doMock' };
  }
  let virtualFlag = null;
  for (const prop of optsNode.properties || []) {
    if (prop.type !== 'ObjectProperty') {
      return { spec: dynSpec, reason: 'spread or accessor property in jest.mock options' };
    }
    const key = propKeyName(prop);
    if (!key) return { spec: dynSpec, reason: 'computed property key in jest.mock options' };
    if (key !== 'virtual') continue;
    if (prop.value?.type !== 'BooleanLiteral') {
      return { spec: dynSpec, reason: 'non-boolean literal for virtual option' };
    }
    virtualFlag = prop.value.value;
  }
  if (virtualFlag !== true) return null;
  const spec = staticStringValue(specNode);
  if (!spec) return { spec: '<dynamic>', reason: 'non-literal module specifier with { virtual: true }' };
  return resolver(spec, file) ? { spec, reason: null } : null;
}

function isJestMockCallee(callee) {
  if (!isMemberLike(callee)) return false;
  if (callee.object?.type !== 'Identifier' || callee.object.name !== 'jest') return false;
  const prop = memberPropName(callee);
  return prop === 'mock' || prop === 'doMock';
}

function checkVirtualMocksInSource(file, src, resolver = moduleExistsOnDisk) {
  if (!src.includes('jest')) return [];
  if (!/\bjest\s*(?:\.\s*(?:do)?[Mm]ock|\[)/.test(src)) return [];
  const ast = parseAst(src, file);
  if (!ast) return matchLines(src, /\bvirtual\s*:\s*true\b/).map((h) => ({ ...h, spec: '<unparsed>', reason: null }));
  const lines = src.split('\n');
  const hits = [];
  const seenLines = new Set();
  const recordHit = (node, spec, reason) => {
    const line = node.loc?.start?.line || 1;
    if (seenLines.has(line)) return;
    seenLines.add(line);
    hits.push({ line, spec, reason, excerpt: lineExcerpt(lines, line) });
  };
  walkAst(ast, (node) => {
    if (!isCallLike(node)) return;
    const isDynamicJest = isMemberLike(node.callee) && node.callee.object?.type === 'Identifier'
      && node.callee.object.name === 'jest' && node.callee.computed && memberPropName(node.callee) === null;
    if (isDynamicJest) {
      recordHit(node, '<dynamic>', 'dynamic jest[...] call');
      return;
    }
    if (!isJestMockCallee(node.callee)) return;
    const args = node.arguments || [];
    if (args.some((a) => a?.type === 'SpreadElement')) {
      recordHit(node, '<spread>', 'spread argument in jest.mock/jest.doMock');
      return;
    }
    const optsNode = args.length >= 3 ? args[2] : (args[1]?.type === 'ObjectExpression' ? args[1] : null);
    if (!optsNode) return;
    const hit = validateInlineMockOptions(optsNode, args[0], file, resolver);
    if (hit) recordHit(node, hit.spec, hit.reason);
  });
  return hits;
}

// =========================================================================
// Rules
// =========================================================================
// Each rule: { id, message, scope?: 'server'|'client'|'all', allowlist: Set<relPath>, check(file, src, ast) -> [{line, excerpt}] }
const RULES = [
  {
    id: 'anthropic-model-ids',
    message:
      'Hardcoded Anthropic model ID. Import a tier (DEEP/FLAGSHIP/WORKHORSE/FAST/VOICE/VISION) from server/config/models.js instead.',
    allowlist: new Set(['server/config/models.js', 'server/services/llm/deep.js']),
    check(file, src) {
      return matchLines(src, ANTHROPIC_MODEL_ID);
    },
  },
  {
    id: 'deep-via-helper',
    message:
      'File references MODELS.DEEP but not createDeepMessage / llm/deep. Every DEEP call site must go through server/services/llm/deep.js (thinking-block stripping + refusal fallback).',
    allowlist: new Set(['server/config/models.js', 'server/services/llm/deep.js']),
    check(file, src) {
      if (!DEEP_TIER_REFS.some((p) => p.test(src))) return [];
      if (DEEP_HELPER_REF.test(src)) return [];
      return DEEP_TIER_REFS.flatMap((p) => matchLines(src, new RegExp(p.source, 'g')));
    },
  },
  {
    id: 'square-processor',
    message:
      'Square payment-processor reference. Stripe is the only payment processor — Square is fully phased out (CLAUDE.md rule 8).',
    allowlist: new Set(),
    check(file, src) {
      return SQUARE_PATTERNS.flatMap((p) => matchLines(src, p));
    },
  },
  {
    id: 'banned-vendors',
    message:
      'Banned external automation/CMS vendor. All automation and site infra is native (CLAUDE.md rule 9).',
    allowlist: new Set(),
    check(file, src) {
      return [...matchLines(src, BANNED_VENDOR_NAMES), ...matchLines(src, BANNED_VENDOR_ENV_KEYS)];
    },
  },
  {
    id: 'no-client-server-timezone-import',
    scope: 'client',
    message:
      'Client code must use client/src/lib/timezone.js; never import server/utils/datetime-et or server/utils/* into the Vite bundle.',
    allowlist: new Set(),
    check(file, src, ast) {
      return checkClientServerTimezoneImport(file, src, ast);
    },
  },
  {
    id: 'no-style-system-mixing',
    scope: 'client',
    message:
      'Do not mix components/ui primitives (Tier 1 V2) with the legacy D palette in the same file (CLAUDE.md rule 4).',
    allowlist: new Set(),
    check(file, src, ast) {
      return checkStyleSystemMixing(file, src, ast);
    },
  },
  {
    id: 'no-reloading-admin-link',
    scope: 'client',
    message:
      'A plain <a> to a staff page reloads the whole app. Use AdminLink (client/src/components/admin/AdminLink.jsx), or target="_blank" for a new tab.',
    // A customer page: its staff link leaves the customer app on purpose.
    allowlist: new Set(['client/src/pages/EstimateViewPage.jsx']),
    check(file, src, ast) {
      return checkReloadingAdminLink(file, src, ast);
    },
  },
  {
    id: 'close-is-an-x',
    scope: 'client',
    message:
      'What closes a pop-up or an open box is an X, never the word Close (owner 2026-12-26). Use CloseButton, or onClose on DialogHeader, from components/ui.',
    allowlist: new Set(),
    check(file, src, ast) {
      return checkCloseWord(file, src, ast);
    },
  },
  {
    id: 'staff-choices-are-switches',
    scope: 'client',
    message:
      'Staff screens have no checkboxes and no radio circles (owner 2026-12-30, rule 29). Use SwitchRow or Switch from components/ui, or FieldSwitch on a technician screen.',
    // Customer and applicant pages keep theirs. The bell settings' radio is out of sight behind its Off, In app and Phone buttons.
    allowlist: new Set([
      ...['billing/AutopayCard', 'billing/SaveCardConsent', 'estimate/AddOnsBlock', 'estimate/HandoffTermsBox', 'estimate/InlineAutoPayCapture', 'portal/CancelFlow', 'portal/ContactAccessControls', 'admin/PushSettingsV2']
        .map((name) => `client/src/components/${name}.jsx`),
      ...['CareersInterviewPage', 'CareersOfferPage', 'ContractSignPage', 'EstimateViewPage', 'MovingPage', 'PortalPage'].map((name) => `client/src/pages/${name}.jsx`),
      'client/src/dev-preview/tokens-preview-main.jsx',
    ]),
    check(file, src, ast) {
      return checkStaffBoxes(file, src, ast);
    },
  },
  {
    id: 'retired-company-name',
    message:
      'Retired company name in runtime code or prompt. Always use "Waves Pest Control" (or "Waves" in customer texts and portal Messages).',
    allowlist: new Set([
      'server/services/comms-lint.js',
      'server/services/service-report/pest-report-voice.js',
      'server/services/service-report/specialty-report-voice.js',
      'server/services/service-report/report-writer-rules.js',
    ]),
    check(file, src, ast) {
      return checkRetiredCompanyName(file, src, ast);
    },
  },
  {
    id: 'no-direct-node-cron',
    scope: 'server',
    message:
      'Import cron from server/utils/scheduled-cron.js instead of node-cron directly (scheduled-cron enforces America/New_York timezone and missed-tick recovery).',
    allowlist: new Set(['server/utils/scheduled-cron.js']),
    check(file, src, ast) {
      return checkDirectNodeCron(file, src, ast);
    },
  },
];

function ruleAppliesToPath(rule, relPath) {
  if (rule.allowlist.has(relPath)) return false;
  if (rule.scope === 'client') return relPath.startsWith('client/src/');
  if (rule.scope === 'server') return relPath.startsWith('server/');
  return true;
}

function needsAstForFile(relPath, src) {
  if (relPath.startsWith('client/src/')) {
    return src.includes('datetime-et')
      || src.includes('server/utils')
      || (/<a\s/.test(src) && src.includes('/admin'))
      || /['"](?:checkbox|radio)['"]/.test(src)
      || /[>}'"]\s*Close\s*[<{'"]/.test(src)
      || (mayImportComponentsUi(relPath, src) && /\bD\b/.test(src))
      || RETIRED_COMPANY_NAME_RX.test(src);
  }
  return RETIRED_COMPANY_NAME_RX.test(src) || src.includes('node-cron');
}

function checkSource(relPath, src) {
  const ast = needsAstForFile(relPath, src) ? parseAst(src, relPath) : null;
  const out = [];
  for (const rule of RULES) {
    if (!ruleAppliesToPath(rule, relPath)) continue;
    for (const hit of rule.check(relPath, src, ast)) {
      out.push({ rule: rule.id, line: hit.line, excerpt: hit.excerpt, message: rule.message });
    }
  }
  return out;
}

// =========================================================================
// Walk + report
// =========================================================================
function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (EXCLUDE_PATTERNS.some((p) => p.test(full))) continue;
    if (e.isDirectory()) walk(full, out);
    else if (EXTENSIONS.has(path.extname(e.name))) out.push(full);
  }
  return out;
}

function walkTests(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (/node_modules|__mocks__/.test(full)) continue;
    if (e.isDirectory()) walkTests(full, out);
    else if (TEST_FILE_NAME_RX.test(e.name)) out.push(full);
  }
  return out;
}

function checkMarkdownBudgets() {
  let violations = 0;
  const budgets = [
    {
      name: 'AGENTS.md',
      rule: 'agents-md-budget',
      limit: 26 * 1024,
      reason: 'Codex truncates the cumulative AGENTS.md chain at 32 KiB',
      fix: 'Sharpen an existing rule instead of adding one, or move prose to a skill / docs/public-route-contracts.md.',
    },
    {
      name: 'CLAUDE.md',
      rule: 'claude-md-budget',
      limit: 24 * 1024,
      reason: 'the file loads into every session',
      fix: 'Gate and env var documentation goes in docs/gates-and-env.md; procedures go in a skill.',
    },
    {
      name: 'docs/whats-true-now.md',
      rule: 'true-now-budget',
      limit: 12 * 1024,
      reason: 'every agent reads the page whole',
      fix: 'Shorten or merge lines, or point to the current doc for that area.',
    },
  ];
  for (const b of budgets) {
    const bytes = fs.statSync(path.join(ROOT, b.name)).size;
    if (bytes > b.limit) {
      violations += 1;
      console.error(`${b.name}  [${b.rule}]`);
      console.error(`    ${bytes} bytes > ${b.limit}-byte budget (${b.reason}).`);
      console.error(`    ${b.fix}\n`);
    }
  }
  return violations;
}

/** Headings in the closed design log dated after it closed. Undated ones are old. */
function lateDesignLogHeadings(text) {
  return text.split('\n').filter((line) => (/^## (\d{4}-\d{2}-\d{2})/.exec(line)?.[1] || '') >= '2026-12-24');
}

function checkDesignLogClosed(onRailway) {
  const late = lateDesignLogHeadings(fs.readFileSync(path.join(ROOT, 'docs/design/DECISIONS.md'), 'utf8'));
  for (const heading of late) {
    console.error(`docs/design/DECISIONS.md  [design-log-closed]${onRailway ? ' (warning only on Railway)' : ''}`);
    console.error(`    ${heading}`);
    console.error('    This file is closed. Put the decision in its own file: docs/design/decisions/YYYY-MM-DD-short-title.md\n');
  }
  return onRailway ? 0 : late.length;
}

function checkGateIndex(onRailway) {
  const { INDEX_FILE: GATE_INDEX_FILE, expectedIndex, currentIndex } = require('./generate-gate-index');
  const problems = [];
  try {
    const expected = expectedIndex();
    const current = currentIndex();
    if (expected !== current) {
      const expectedLines = expected.split('\n');
      const currentLines = current.split('\n');
      const expectedSet = new Set(expectedLines);
      const currentSet = new Set(currentLines);
      problems.push(
        ...expectedLines.filter((line) => !currentSet.has(line)).map((line) => `missing or changed: ${line}`),
        ...currentLines.filter((line) => !expectedSet.has(line)).map((line) => `no longer true: ${line}`),
      );
      if (!problems.length) problems.push('the lines are in a different order');
    }
  } catch (err) {
    problems.push(`the gate scan failed: ${err.message}`);
  }
  if (!problems.length) return 0;
  console.error(`${GATE_INDEX_FILE}  [gate-index]${onRailway ? ' (warning only on Railway)' : ''}`);
  for (const line of problems.slice(0, 10)) console.error(`    ${line.slice(0, 160)}`);
  if (problems.length > 10) console.error(`    ... and ${problems.length - 10} more line(s).`);
  console.error('    The index differs from the gates the code reads. Run `npm run gates:index` and commit the file.\n');
  return onRailway ? 0 : 1;
}

function checkGateCatalogue(onRailway) {
  const GATE_CATALOGUE_BASELINE = path.join(__dirname, 'gate-catalogue-baseline.json');
  const problems = [];
  try {
    const { gatesMissingCatalogueLine } = require('./gate-catalogue');
    const missing = new Set(gatesMissingCatalogueLine());
    const baseline = new Set(JSON.parse(fs.readFileSync(GATE_CATALOGUE_BASELINE, 'utf8')).gates);
    for (const name of [...missing].filter((n) => !baseline.has(n)).sort()) {
      problems.push(`${name}: add its line to the header of server/config/feature-gates.js (\` *   ${name}=true (what it does, owner date, kill)\`)`);
    }
    for (const name of [...baseline].filter((n) => !missing.has(n)).sort()) {
      problems.push(`${name}: has its line now (or is gone), so remove it from ${rel(GATE_CATALOGUE_BASELINE)}`);
    }
  } catch (err) {
    problems.push(`the gate catalogue check failed: ${err.message}`);
  }
  if (!problems.length) return 0;
  console.error(`server/config/feature-gates.js  [gate-catalogue]${onRailway ? ' (warning only on Railway)' : ''}`);
  for (const line of problems.slice(0, 10)) console.error(`    ${line.slice(0, 200)}`);
  if (problems.length > 10) console.error(`    ... and ${problems.length - 10} more.`);
  console.error('    Settings → Features shows a gate\'s line as what it does, and only a gate with one can be flipped there.\n');
  return onRailway ? 0 : 1;
}

function checkDeadBellCatalog(baseline) {
  try {
    const catalog = loadBellCatalog(ROOT);
    const problems = checkBellRegistryConsistency(catalog, baseline);
    for (const p of problems) {
      console.error(`${p.file}  [no-dead-bell-wire:${p.kind}]\n    ${p.detail}\n`);
    }
    return { catalog, violations: problems.length };
  } catch (err) {
    console.error(`server/services/notification-bell-policy.js  [no-dead-bell-wire]\n    Failed to load bell catalog: ${err.message}\n`);
    return { catalog: null, violations: 1 };
  }
}

// The scheduled doc jobs (docs/doc-upkeep.md) may correct facts, never a ruling
// or code. Their branches carry this name; other branches change rulings on the
// owner's word.
function checkDocJobBranch(env = process.env) {
  if (!/^docs\/upkeep-/.test(env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || '')) return 0;
  if (!require('./doc-references').baseOnMain(ROOT)) {
    console.warn('[doc-job] no main here to compare with; the CI gates job checks this branch.');
    return 0;
  }
  const { notDocs, rulings } = require('./doc-audit').checkBranch(ROOT);
  for (const entry of notDocs) console.error(`[doc-job] not a doc: ${entry}`);
  for (const entry of rulings) console.error(`[doc-job] a passage that cites a ruling changed: ${entry}`);
  return notDocs.length + rulings.length;
}

function checkDocReferences(onRailway) {
  if (onRailway) return 0; // the build has no git checkout to list files from, and stale prose must not stop a deploy
  const { own, onMain } = require('./doc-references').judgeMisses();
  for (const entry of onMain) console.warn(`doc-references: on main already, or no main here to compare with; not blocking: ${entry}`);
  if (!own.length) return 0;
  console.error('Docs name something that is not in the code  [doc-references]');
  for (const entry of own) console.error(`    ${entry}`);
  console.error('    Correct the doc in this PR, or say there that it is retired. Never add to the baseline. A doc correction keeps the words and date of an owner ruling.\n');
  return own.length;
}

function main() {
  const files = SCAN_DIRS.reduce((acc, d) => walk(d, acc), []).concat(
    SCAN_FILES.filter((f) => fs.existsSync(f)),
  );

  const aiFenceBaseline = loadAiFenceBaseline();
  const aiFenceScanned = { cronSchedules: {}, internalsExports: {} };
  const deadBellBaseline = loadDeadBellBaseline();
  const deadBellScanned = {};
  const paidSdkBaseline = loadPaidSdkBaseline();
  const paidSdkScanned = {};
  const directMoveBaseline = loadDirectVisitMoveBaseline();
  const directMoveScanned = {};
  const prelaunchBaseline = loadPrelaunchFenceBaseline();
  const prelaunchScanned = emptyPrelaunchScanned();
  const { catalog: bellCatalog, violations: catalogViolations } = checkDeadBellCatalog(deadBellBaseline);
  let violations = catalogViolations;
  for (const file of files) {
    const relPath = rel(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const hit of checkSource(relPath, src)) {
      violations += 1;
      console.error(`${relPath}:${hit.line}  [${hit.rule}]`);
      console.error(`    ${hit.excerpt}`);
      console.error(`    ${hit.message}\n`);
    }
    violations += reportAiFenceViolations(relPath, src, aiFenceBaseline, aiFenceScanned);
    if (bellCatalog) {
      violations += reportDeadBellViolations(relPath, src, bellCatalog, deadBellBaseline, deadBellScanned);
    }
    violations += reportPaidSdkViolations(relPath, src, paidSdkBaseline, paidSdkScanned);
    violations += reportDirectVisitMoveViolations(relPath, src, directMoveBaseline, directMoveScanned);
    violations += reportPrelaunchFenceViolations(relPath, src, prelaunchBaseline, prelaunchScanned);
  }
  violations += reportStaleAiFenceBaseline(aiFenceBaseline, aiFenceScanned);
  if (bellCatalog) {
    violations += reportStaleDeadBellBaseline(deadBellBaseline, deadBellScanned);
  }
  violations += reportStalePaidSdkBaseline(paidSdkBaseline, paidSdkScanned);
  violations += reportStaleDirectVisitMoveBaseline(directMoveBaseline, directMoveScanned);
  violations += reportStalePrelaunchFenceBaseline(prelaunchBaseline, prelaunchScanned);
  violations += reportMissingExports(files.filter((file) => rel(file).startsWith('server/')));

  // Rules 13–16 — test hygiene & anti-gaming guards (owner 2026-12-04).
  const testFiles = TEST_SCAN_DIRS.reduce((acc, d) => walkTests(d, acc), []);
  const testBaseline = loadTestGuardBaseline();
  for (const file of testFiles) {
    const relPath = rel(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const hit of checkVirtualMocksInSource(file, src)) {
      violations += 1;
      console.error(`${relPath}:${hit.line}  [no-virtual-mock-real-module]`);
      console.error(`    ${hit.excerpt}`);
      if (hit.reason) {
        console.error(`    Pass inline literal options to jest.mock/jest.doMock instead of ${hit.reason}, and reserve { virtual: true } for nonexistent modules.\n`);
      } else {
        console.error(`    Remove { virtual: true } from jest.mock('${hit.spec}') — '${hit.spec}' resolves to a real module on disk, and warmed shared Jest workers bypass virtual mocks for real packages.\n`);
      }
    }
    violations += reportTestGuardViolations(file, relPath, src, testBaseline);
  }

  // Markers Railway injects into a deployment's build, never a credential a
  // developer exports (RAILWAY_TOKEN must not switch the rule off locally).
  const onRailway = Boolean(process.env.RAILWAY_DEPLOYMENT_ID || process.env.RAILWAY_GIT_COMMIT_SHA);
  violations += checkMarkdownBudgets();
  violations += checkDesignLogClosed(onRailway);
  violations += checkGateIndex(onRailway);
  violations += checkGateCatalogue(onRailway);
  violations += checkDocReferences(onRailway);
  violations += checkDocJobBranch();

  if (violations) {
    console.error(`check:domain-rules — ${violations} violation(s) in ${files.length} runtime + ${testFiles.length} test files.`);
    process.exit(1);
  }
  console.log(`check:domain-rules — clean (${files.length} runtime + ${testFiles.length} test files scanned).`);
}

if (require.main === module) main();

module.exports = {
  RULES,
  lateDesignLogHeadings,
  checkSource,
  checkVirtualMocksInSource,
  checkMutedTestsInSource,
  checkFeatureGatesMockInSource,
  checkSourceCharSliceInSource,
  checkCronSchedulesInSource,
  checkInternalsExportInSource,
  reportAiFenceViolations,
  reportStaleAiFenceBaseline,
  checkDeadBellWiresInSource,
  reportDeadBellViolations,
  reportStaleDeadBellBaseline,
  checkPaidSdkInSource,
  reportPaidSdkViolations,
  reportStalePaidSdkBaseline,
  checkDirectVisitMovesInSource,
  reportDirectVisitMoveViolations,
  reportStaleDirectVisitMoveBaseline,
  checkDirectVisitStatusInSource,
  checkDuplicateStopDurationsInSource,
  checkClientUiHygieneInSource,
  reportPrelaunchFenceViolations,
  reportStalePrelaunchFenceBaseline,
  moduleExistsOnDisk,
};
