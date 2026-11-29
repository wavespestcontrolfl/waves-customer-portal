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
 *  12. no-blind-anthropic-content-zero — raw Anthropic SDK responses must be
 *      read via anthropicText() / stripThinkingBlocks() / createDeepMessage(),
 *      never blind `.content[0].text` (always-thinking models lead with a
 *      thinking block).
 *
 *  13. node-cron-requires-et-timezone — every `cron.schedule(...)` call must
 *      pass `{ timezone: 'America/New_York' }` (Railway runs TZ=UTC).
 *
 *  14. no-virtual-mock-real-module — `jest.mock('<spec>', ..., { virtual: true })`
 *      is forbidden when `<spec>` resolves to a real module on disk (warmed
 *      shared Jest workers bypass virtual mocks for real packages).
 *
 * Scope: runtime server/ + client/src for rules 1–4 and 9–13; server/tests/
 * and client/src/ `*.test.*` for rule 14.
 *
 * Run: `node scripts/check-domain-rules.js` or `npm run check:domain-rules`.
 * Exit code 0 = clean, 1 = violations found.
 * Runs in Railway `prebuild` and the CI gates job.
 */

const fs = require('fs');
const path = require('path');
const { parse: babelParse } = require('@babel/parser');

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
const SCAN_FILES = [];
const EXTENSIONS = new Set(['.js', '.jsx']);
const EXCLUDE_PATTERNS = [
  /\.test\.jsx?$/,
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
const CONTENT_PRECHECK_RX = /\bcontent\b/;
const RAW_ANTHROPIC_PRECHECK_RX = /(?:\bmessages\b[\s\S]{0,40}\b(?:create|stream)\b|\bfinalMessage\b|\bcreateIbMessage\b)/;
const CRON_PRECHECK_RX = /(?:\.schedule\s*\(|\[['"`]schedule['"`]\]|node-cron|scheduled-cron)/;
const CRON_MODULE_SPEC_RX = /^(?:node-cron|(?:.*\/)?scheduled-cron(?:\.[cm]?js)?)$/;
const VIRTUAL_OPT_PRECHECK_RX = /\bvirtual\b/;
const ET_TIMEZONE = 'America/New_York';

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

function identOrThisName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  return null;
}

function moduleSpecFromNode(node) {
  if (!node) return null;
  if (
    (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
    && node.source && node.source.type === 'StringLiteral'
  ) {
    return node.source.value;
  }
  if (node.type === 'CallExpression' && node.arguments.length >= 1) {
    const isRequire = node.callee.type === 'Identifier' && node.callee.name === 'require';
    const isDynamicImport = node.callee.type === 'Import';
    if (isRequire || isDynamicImport) return staticStringValue(node.arguments[0]);
  }
  return null;
}

function isObjectOrFrozenObject(init) {
  if (!init) return false;
  if (init.type === 'ObjectExpression') return true;
  if (
    init.type === 'CallExpression'
    && init.callee?.type === 'MemberExpression'
    && init.callee.object?.type === 'Identifier' && init.callee.object.name === 'Object'
    && isNamedProp(init.callee, 'freeze')
    && init.arguments[0]?.type === 'ObjectExpression'
  ) {
    return true;
  }
  return false;
}

// =========================================================================
// AST rule checkers (rules 9–14)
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

function isCallLike(node) {
  return Boolean(node && (node.type === 'CallExpression' || node.type === 'OptionalCallExpression'));
}

const SAFE_NONE = 0;
const SAFE_STRIP_FN = 1;
const SAFE_DEEP_FN = 2;
const SAFE_LLM_MOD = 4;
const LLM_HELPER_MOD_RX = /(?:^|\/)llm\/(?:deep|call)(?:\.(?:c|m)?js)?$/;

function isLlmHelperModulePath(spec) {
  return typeof spec === 'string' && LLM_HELPER_MOD_RX.test(spec);
}

function lookupSafeHelper(scopes, name) {
  if (!scopes) return undefined;
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].safeHelpers?.has(name)) return scopes[i].safeHelpers.get(name);
  }
  return undefined;
}

function evalSafeHelperMember(cur, scopes) {
  const prop = memberPropName(cur);
  if (prop === 'stripThinkingBlocks') return SAFE_STRIP_FN;
  if (prop === 'createDeepMessage') return SAFE_DEEP_FN;
  if (evalSafeHelperKind(cur.object, scopes) & SAFE_LLM_MOD) {
    if (prop === 'stripThinkingBlocks') return SAFE_STRIP_FN;
    if (prop === 'createDeepMessage') return SAFE_DEEP_FN;
  }
  return SAFE_NONE;
}

function evalSafeHelperKind(expr, scopes = null) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur) return SAFE_NONE;
  if (isCallLike(cur) && cur.callee?.type === 'Identifier' && cur.callee.name === 'require') {
    return isLlmHelperModulePath(staticStringValue(cur.arguments?.[0])) ? SAFE_LLM_MOD : SAFE_NONE;
  }
  if (cur.type === 'Identifier') {
    const tracked = lookupSafeHelper(scopes, cur.name);
    if (tracked !== undefined) return tracked;
    if (cur.name === 'stripThinkingBlocks') return SAFE_STRIP_FN;
    if (cur.name === 'createDeepMessage') return SAFE_DEEP_FN;
    return SAFE_NONE;
  }
  if (isMemberLike(cur)) return evalSafeHelperMember(cur, scopes);
  return SAFE_NONE;
}

function importSpecifierSafeKind(spec) {
  if (spec.type === 'ImportSpecifier') {
    if (spec.imported?.name === 'stripThinkingBlocks') return SAFE_STRIP_FN;
    if (spec.imported?.name === 'createDeepMessage') return SAFE_DEEP_FN;
    return SAFE_NONE;
  }
  if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') return SAFE_LLM_MOD;
  return SAFE_NONE;
}

function recordAnthropicImport(stmt, rootScope) {
  if (stmt?.type !== 'ImportDeclaration' || !isLlmHelperModulePath(stmt.source?.value)) return;
  for (const spec of stmt.specifiers || []) {
    const kind = importSpecifierSafeKind(spec);
    if (kind && spec.local?.name) rootScope.safeHelpers.set(spec.local.name, kind);
  }
}

function extractSafeHelperPropKind(prop, rhsKind) {
  if (!(rhsKind & SAFE_LLM_MOD) || prop?.type !== 'ObjectProperty') return null;
  const key = propKeyName(prop);
  const fnBit = key === 'stripThinkingBlocks' ? SAFE_STRIP_FN : (key === 'createDeepMessage' ? SAFE_DEEP_FN : SAFE_NONE);
  if (!fnBit) return null;
  const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
  return target?.type === 'Identifier' ? { name: target.name, kind: fnBit } : null;
}

function recordSafeHelperPatternBind(pattern, rhsExpr, scopes, setFn) {
  if (!pattern || !rhsExpr) return;
  const rhsKind = evalSafeHelperKind(rhsExpr, scopes);
  if (!rhsKind) return;
  if (pattern.type === 'Identifier') { setFn(pattern.name, rhsKind); return; }
  if (pattern.type !== 'ObjectPattern') return;
  for (const prop of pattern.properties || []) {
    const hit = extractSafeHelperPropKind(prop, rhsKind);
    if (hit) setFn(hit.name, hit.kind);
  }
}

function declHasAliasedStripHelper(node) {
  if (node.id?.type === 'ObjectPattern') {
    return (node.id.properties || []).some((p) => {
      if (propKeyName(p) !== 'stripThinkingBlocks') return false;
      const target = p.value?.type === 'AssignmentPattern' ? p.value.left : p.value;
      return Boolean(target?.type === 'Identifier' && target.name !== 'stripThinkingBlocks');
    });
  }
  if (node.id?.type === 'Identifier') {
    return Boolean((evalSafeHelperKind(node.init) & SAFE_STRIP_FN) && node.id.name !== 'stripThinkingBlocks');
  }
  return false;
}

function fileHasAliasedStripHelper(ast) {
  let found = false;
  walkAst(ast, (node) => {
    if (found) return false;
    if (node.type === 'ImportDeclaration' && isLlmHelperModulePath(node.source?.value)) {
      if ((node.specifiers || []).some((s) => s.type === 'ImportSpecifier' && s.imported?.name === 'stripThinkingBlocks' && s.local?.name !== 'stripThinkingBlocks')) {
        found = true;
        return false;
      }
    } else if (node.type === 'VariableDeclarator' && node.init && declHasAliasedStripHelper(node)) {
      found = true;
      return false;
    }
    return undefined;
  });
  return found;
}

function isSafeAnthropicCall(node, scopes = null) {
  const expr = node && node.type === 'AwaitExpression' ? node.argument : node;
  if (!isCallLike(expr)) return false;
  return Boolean(evalSafeHelperKind(expr.callee, scopes) & (SAFE_STRIP_FN | SAFE_DEEP_FN));
}

function isStripThinkingBlocksCallee(callee, scopes = null) {
  return Boolean(evalSafeHelperKind(callee, scopes) & SAFE_STRIP_FN);
}

function isMemberLike(node) {
  return Boolean(node && (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression'));
}

function isNamedProp(node, name) {
  if (!isMemberLike(node)) return false;
  if (!node.computed) return node.property?.type === 'Identifier' && node.property.name === name;
  return staticStringValue(node.property) === name;
}

const ARRAY_ITER_METHODS = new Set([
  'forEach', 'map', 'flatMap', 'filter', 'find', 'findLast', 'some', 'every', 'findIndex', 'findLastIndex',
]);
const ARRAY_REDUCE_METHODS = new Set(['reduce', 'reduceRight']);

function memberPropName(node) {
  if (!isMemberLike(node)) return null;
  if (!node.computed) return node.property?.type === 'Identifier' ? node.property.name : null;
  if (node.property?.type === 'NumericLiteral') return String(node.property.value);
  return staticStringValue(node.property);
}

function isKnownEmptyArrayExpr(expr) {
  const cur = unwrapPromisePassthrough(expr);
  return Boolean(cur?.type === 'ArrayExpression' && !(cur.elements && cur.elements.length));
}

function reduceSkipFallbackSnap(method, elemSnaps, hasInit, initSnap) {
  if (hasInit) {
    const mayBeEmpty = !elemSnaps.length || Boolean(elemSnaps[0]?.canInsertBefore) || Boolean(elemSnaps[0]?.isTailSummary);
    return mayBeEmpty ? initSnap : null;
  }
  if (!elemSnaps.length) return null;
  const mayBeSingle = elemSnaps.length === 1 || Boolean(elemSnaps[1]?.canInsertBefore) || Boolean(elemSnaps[0]?.isTailSummary);
  if (!mayBeSingle) return null;
  if (elemSnaps[0]?.isTailSummary || elemSnaps[0]?.canInsertBefore) return toCleanIndexedSnap(mergeIterableElementSnaps(elemSnaps));
  return toCleanIndexedSnap(method === 'reduceRight' ? elemSnaps[elemSnaps.length - 1] : elemSnaps[0]);
}

function reduceAlwaysSkipsCallback(recv, elemSnaps, hasInit, isKnownEmpty = false) {
  if (!elemSnaps.length && (isKnownEmpty || isKnownEmptyArrayExpr(recv))) return true;
  if (hasInit) return false;
  return elemSnaps.length === 1 && !elemSnaps[0]?.isTailSummary;
}

const MAX_REDUCE_ITERS = 6;

function reduceCanRunTwice(elemSnaps, hasInit) {
  if (!elemSnaps.length) return true;
  if (elemSnaps.some((s) => Boolean(s?.isTailSummary || s?.canInsertBefore))) return true;
  return hasInit ? elemSnaps.length >= 2 : elemSnaps.length >= 3;
}

function runReduceFixedPoint(cbEntries, initialAcc, elemSnap, arrSnap, canRunTwice, runPass) {
  if (!cbEntries.length) return;
  let accSnap = initialAcc;
  for (let iter = 0; iter < MAX_REDUCE_ITERS; iter += 1) {
    const cbRetSnap = runPass([accSnap, elemSnap, { fns: [] }, arrSnap]);
    if (!canRunTwice) break;
    const nextAcc = mergeTwoSnaps(accSnap, boundSnapBindDepth(toCleanIndexedSnap(cbRetSnap)));
    if (snapCacheTag(nextAcc) === snapCacheTag(accSnap)) break;
    accSnap = nextAcc;
  }
}

function isZeroIndex(node) {
  if (!isMemberLike(node) || !node.computed) return false;
  return (node.property?.type === 'NumericLiteral' && node.property.value === 0)
    || staticStringValue(node.property) === '0';
}

const ANTHROPIC_FILE_SIGNAL_RX = /(?:@anthropic-ai\/sdk|\bAnthropic\b|\bcreateIbMessage\b|llm\/(?:call|deep)\b)/;
const TWILIO_OBJ_KEY_NAMES = new Set(['to', 'from', 'body', 'messagingServiceSid']);
const ANTHROPIC_OBJ_KEY_NAMES = new Set(['model', 'messages', 'max_tokens', 'system']);

function callArgObjectKeys(callNode) {
  const firstArg = callNode.arguments?.[0];
  if (!firstArg || firstArg.type !== 'ObjectExpression') return null;
  const keys = new Set();
  for (const prop of firstArg.properties) {
    if (prop.type === 'ObjectProperty') {
      const k = propKeyName(prop);
      if (k) keys.add(k);
    }
  }
  return keys;
}

function isTwilioMessagesReceiver(messagesExpr) {
  const recv = messagesExpr?.object;
  return Boolean(recv?.type === 'Identifier' && /twilio/i.test(recv.name));
}

function keysLookTwilioOnly(keys) {
  let hasTwilioKey = false;
  let hasAnthropicKey = false;
  for (const k of keys) {
    if (TWILIO_OBJ_KEY_NAMES.has(k)) hasTwilioKey = true;
    if (ANTHROPIC_OBJ_KEY_NAMES.has(k)) hasAnthropicKey = true;
  }
  return hasTwilioKey && !hasAnthropicKey;
}

function isTwilioMessagesCreate(callNode) {
  if (isTwilioMessagesReceiver(callNode.callee?.object)) return true;
  const keys = callArgObjectKeys(callNode);
  return keys ? keysLookTwilioOnly(keys) : false;
}

function extractIndirectArgObj(expr, indirect) {
  if (!indirect) return expr.arguments?.[0];
  if (indirect === 'call') return expr.arguments?.[1];
  const arr = expr.arguments?.[1];
  return arr?.type === 'ArrayExpression' ? arr.elements?.[0] : null;
}

function isMessagesCreateCall(expr, hasAnthropicSignal, callee = expr.callee, argExpr = expr.arguments?.[0]) {
  if (!isNamedProp(callee, 'create') || !isNamedProp(callee.object, 'messages') || isTwilioMessagesReceiver(callee.object)) {
    return false;
  }
  const probe = argExpr ? { callee, arguments: [argExpr] } : { callee, arguments: [] };
  if (isTwilioMessagesCreate(probe)) return false;
  const keys = callArgObjectKeys(probe);
  return hasAnthropicSignal || Boolean(keys && (keys.has('model') || keys.has('messages') || keys.has('max_tokens')));
}

function isDirectRawAnthropicCall(node, hasAnthropicSignal) {
  const expr = node && node.type === 'AwaitExpression' ? node.argument : node;
  if (!isCallLike(expr)) return false;
  const indirect = indirectCallKind(expr.callee);
  const callee = indirect ? expr.callee.object : expr.callee;
  if (callee?.type === 'Identifier' && callee.name === 'createIbMessage') return true;
  if (isNamedProp(callee, 'createIbMessage')) return true;
  if (isNamedProp(callee, 'finalMessage') && (hasAnthropicSignal || isDirectRawAnthropicCall(unwrapPromisePassthrough(callee.object), hasAnthropicSignal))) {
    return true;
  }
  if (isNamedProp(callee, 'stream') && isNamedProp(callee.object, 'messages')) return true;
  return isMessagesCreateCall(expr, hasAnthropicSignal, callee, extractIndirectArgObj(expr, indirect));
}

const RAW_SDK_CREATE_FN = Object.freeze({ type: 'RawSdkFn', start: 'sdk:create', rawSdkKind: 'create', params: [], body: null });
const RAW_SDK_STREAM_FN = Object.freeze({ type: 'RawSdkFn', start: 'sdk:stream', rawSdkKind: 'stream', params: [], body: null });
const RAW_SDK_IB_FN = Object.freeze({ type: 'RawSdkFn', start: 'sdk:ib', rawSdkKind: 'ib', params: [], body: null });
const RAW_SDK_FINAL_FN = Object.freeze({ type: 'RawSdkFn', start: 'sdk:final', rawSdkKind: 'finalMessage', params: [], body: null });

function resolveRawSdkMethodNode(expr, scopes, callIndexedSource) {
  if (!callIndexedSource?.isAnthropic || !expr) return null;
  if ((expr.type === 'Identifier' && expr.name === 'createIbMessage') || isNamedProp(expr, 'createIbMessage')) return RAW_SDK_IB_FN;
  if (isNamedProp(expr, 'create') && isNamedProp(expr.object, 'messages') && !isTwilioMessagesReceiver(expr.object)) {
    return RAW_SDK_CREATE_FN;
  }
  if (isNamedProp(expr, 'stream') && isNamedProp(expr.object, 'messages') && !isTwilioMessagesReceiver(expr.object)) {
    return RAW_SDK_STREAM_FN;
  }
  if (
    isNamedProp(expr, 'finalMessage')
    && (callIndexedSource.hasAnthropicSignal || isRawResponseExpr(expr.object, scopes, false, callIndexedSource))
  ) {
    return RAW_SDK_FINAL_FN;
  }
  return null;
}

function isRawSdkEntryCallValid(entry, argSnaps, hasAnthropicSignal) {
  if (entry.node?.rawSdkKind !== 'create') return true;
  const boundRecv = entry.boundThis?.expr;
  if (boundRecv && isNamedProp(boundRecv, 'messages') && isTwilioMessagesReceiver(boundRecv)) return false;
  const firstExpr = (entry.boundArgs?.[0] || argSnaps?.[0])?.expr;
  if (firstExpr?.type === 'ObjectExpression') {
    const keys = callArgObjectKeys({ arguments: [firstExpr] });
    if (keys) {
      if (keysLookTwilioOnly(keys)) return false;
      return hasAnthropicSignal || keys.has('model') || keys.has('messages') || keys.has('max_tokens');
    }
  }
  return hasAnthropicSignal;
}

function isPromiseStaticCall(expr, name) {
  return Boolean(
    isCallLike(expr)
    && isNamedProp(expr.callee, name)
    && expr.callee.object?.type === 'Identifier'
    && expr.callee.object.name === 'Promise'
    && expr.arguments?.[0],
  );
}

function isPromiseSelectCall(expr) {
  return isPromiseStaticCall(expr, 'race') || isPromiseStaticCall(expr, 'any');
}

const OBJECT_IDENTITY_METHODS = new Set(['freeze', 'seal', 'preventExtensions']);

function isObjectIdentityCall(expr) {
  return Boolean(
    isCallLike(expr)
    && isMemberLike(expr.callee)
    && expr.callee.object?.type === 'Identifier'
    && expr.callee.object.name === 'Object'
    && OBJECT_IDENTITY_METHODS.has(memberPropName(expr.callee))
    && expr.arguments?.[0]
    && expr.arguments[0].type !== 'SpreadElement',
  );
}

function unwrapPromiseStep(cur) {
  if (!cur) return cur;
  if (cur.type === 'AwaitExpression') return cur.argument;
  if (isCallLike(cur) && (isNamedProp(cur.callee, 'catch') || isNamedProp(cur.callee, 'finally'))) {
    return cur.callee.object;
  }
  if (isPromiseStaticCall(cur, 'resolve')) return cur.arguments[0];
  if (isObjectIdentityCall(cur)) return cur.arguments[0];
  return cur;
}

function unwrapPromisePassthrough(expr) {
  let cur = expr;
  while (cur) {
    const next = unwrapPromiseStep(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function callbackReturnsRawAnthropicCall(fnNode, hasAnthropicSignal) {
  if (!fnNode || (fnNode.type !== 'ArrowFunctionExpression' && fnNode.type !== 'FunctionExpression')) return false;
  if (fnNode.body && fnNode.body.type !== 'BlockStatement') {
    const innerBody = unwrapPromisePassthrough(fnNode.body);
    return !isSafeAnthropicCall(fnNode.body) && !isSafeAnthropicCall(innerBody) && isDirectRawAnthropicCall(innerBody, hasAnthropicSignal);
  }
  let returnsRaw = false;
  walkAst(fnNode.body, (inner) => {
    if (returnsRaw) return false;
    if (inner !== fnNode && FUNC_NODE_TYPES.has(inner.type)) return false;
    if (inner.type === 'ReturnStatement' && inner.argument && !isSafeAnthropicCall(inner.argument)) {
      const unwrapped = unwrapPromisePassthrough(inner.argument);
      if (!isSafeAnthropicCall(unwrapped) && isDirectRawAnthropicCall(unwrapped, hasAnthropicSignal)) {
        returnsRaw = true;
        return false;
      }
    }
    return undefined;
  });
  return returnsRaw;
}

function isRawAnthropicCall(node, hasAnthropicSignal) {
  const expr = unwrapPromisePassthrough(node);
  if (!isCallLike(expr)) return false;
  if (isDirectRawAnthropicCall(expr, hasAnthropicSignal)) return true;
  const isLedger = (expr.callee?.type === 'Identifier' && expr.callee.name === 'ledgerCall')
    || isNamedProp(expr.callee, 'ledgerCall');
  if (!isLedger) return false;
  return (expr.arguments || []).some((arg) => callbackReturnsRawAnthropicCall(arg, hasAnthropicSignal));
}

function isRawSdkPrecheckNode(node, hasAnthropicSignal) {
  if (isDirectRawAnthropicCall(node, hasAnthropicSignal)) return true;
  if ((isNamedProp(node, 'create') || isNamedProp(node, 'stream')) && isNamedProp(node.object, 'messages') && !isTwilioMessagesReceiver(node.object)) {
    return true;
  }
  if ((node.type === 'Identifier' && node.name === 'createIbMessage') || isNamedProp(node, 'createIbMessage')) return true;
  return Boolean(hasAnthropicSignal && isNamedProp(node, 'messages') && !isTwilioMessagesReceiver(node));
}

function astHasRawAnthropicCall(ast, src) {
  const hasAnthropicSignal = ANTHROPIC_FILE_SIGNAL_RX.test(src);
  let found = false;
  walkAst(ast.program, (node) => {
    if (found) return false;
    if (isRawSdkPrecheckNode(node, hasAnthropicSignal)) { found = true; return false; }
    return undefined;
  });
  return found;
}

function collectPatternIdentifiers(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'Identifier') out.push(pattern.name);
  else if (pattern.type === 'RestElement') collectPatternIdentifiers(pattern.argument, out);
  else if (pattern.type === 'AssignmentPattern') collectPatternIdentifiers(pattern.left, out);
  else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) collectPatternIdentifiers(el, out);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') collectPatternIdentifiers(prop.argument, out);
      else if (prop.type === 'ObjectProperty') collectPatternIdentifiers(prop.value, out);
    }
  }
  return out;
}

function findBindingScope(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const s = scopes[i];
    if (s.rawResponses.has(name) || s.rawContentArrays.has(name) || s.localFns.has(name)) return s;
  }
  return scopes[scopes.length - 1];
}

function isSameFnEntry(a, b) {
  return Boolean(
    a && b
    && a.node === b.node
    && a.depth === b.depth
    && (a.envSig || '') === (b.envSig || '')
    && (a.boundSig || '') === (b.boundSig || '')
    && (a.outerDepth ?? -1) === (b.outerDepth ?? -1),
  );
}

function fnEntryTag(e) {
  return `${e.node.start}@${e.depth}${e.envSig ? `(${e.envSig})` : ''}${e.boundSig ? `[${e.boundSig}]` : ''}`;
}

function lookupLocalFnEntries(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].localFns.has(name)) {
      return [...(scopes[i].localFns.get(name) || [])];
    }
  }
  return [];
}

function setLocalFn(scope, name, entry) {
  scope.localFns.set(name, entry ? [entry] : []);
}

function sameFnKey(a, b) {
  return Boolean(a && b && a.node === b.node && a.depth === b.depth && (a.outerDepth ?? -1) === (b.outerDepth ?? -1));
}

const MAX_BIND_NEST_DEPTH = 3;

function stripEntryBoundArgs(e) {
  const base = { node: e.node, depth: e.depth };
  if (e.outerDepth !== undefined) base.outerDepth = e.outerDepth;
  if (e.envScopes) { base.envScopes = e.envScopes; base.envSig = e.envSig; }
  return base;
}

function boundFnEntryDepth(e, seenNodes, depth) {
  if (!e || !e.boundArgs?.length) return e;
  if (depth >= MAX_BIND_NEST_DEPTH || seenNodes.has(e.node)) return stripEntryBoundArgs(e);
  const nextSeen = new Set(seenNodes);
  nextSeen.add(e.node);
  const boundArgs = e.boundArgs.map((s) => boundSnapBindDepth(s, nextSeen, depth + 1));
  return { ...e, boundArgs, boundSig: boundArgs.map(snapCacheTag).join(';') };
}

function boundFnListDepth(entries, seenNodes, depth) {
  const out = [];
  for (const e of entries || []) {
    const b = boundFnEntryDepth(e, seenNodes, depth);
    if (b && !out.some((u) => isSameFnEntry(u, b))) out.push(b);
  }
  return out;
}

function boundSnapBindDepth(snap, seenNodes = new Set(), depth = 0) {
  if (!snap) return snap;
  const fns = snap.fns?.length ? boundFnListDepth(snap.fns, seenNodes, depth) : [];
  const getters = snap.getters?.length ? boundFnListDepth(snap.getters, seenNodes, depth) : null;
  const indexed = snap.indexed?.length ? snap.indexed.map((s) => boundSnapBindDepth(s, seenNodes, depth)) : null;
  const props = snap.props?.size
    ? new Map(Array.from(snap.props.entries(), ([k, v]) => [k, boundSnapBindDepth(v, seenNodes, depth)]))
    : null;
  return { ...snap, fns, getters, indexed, props };
}

function widenIndexedItem(item) {
  if (!item) return item;
  const fns = item.fns?.length ? widenFnList(item.fns) : item.fns;
  const getters = item.getters?.length ? widenFnList(item.getters) : item.getters;
  const indexed = item.indexed?.length ? item.indexed.map(widenIndexedItem) : item.indexed;
  const props = item.props?.size
    ? new Map(Array.from(item.props.entries(), ([k, v]) => [k, widenIndexedItem(v)]))
    : item.props;
  return { ...item, fns, getters, indexed, props };
}

function widenFnEntry(e) {
  if (!e) return e;
  const base = e.envScopes ? { node: e.node, depth: e.depth } : { node: e.node, depth: e.depth, outerDepth: e.outerDepth };
  if (!e.boundArgs?.length) return e.envScopes || e.outerDepth !== undefined ? base : e;
  const boundArgs = e.boundArgs.map((s) => boundSnapBindDepth(s, new Set([e.node]), 1));
  return { ...base, boundArgs, boundSig: boundArgs.map(snapCacheTag).join(';') };
}

function widenFnList(entries) {
  const out = [];
  for (const e of entries || []) {
    const w = widenFnEntry(e);
    if (w && !out.some((u) => isSameFnEntry(u, w))) out.push(w);
  }
  return out;
}

function stripClosureEnvsFromScopes(stack) {
  return stack.map((s) => {
    const copy = {
      scopeId: s.scopeId,
      localFns: new Map(Array.from(s.localFns.entries(), ([k, entries]) => [k, widenFnList(entries)])),
      indexedOrigins: new Map(Array.from(s.indexedOrigins.entries(), ([k, list]) => [
        k,
        list.map(widenIndexedItem),
      ])),
      isFnScope: Boolean(s.isFnScope),
    };
    if (s.rawResponses) copy.rawResponses = new Map(s.rawResponses);
    if (s.rawContentArrays) copy.rawContentArrays = new Map(s.rawContentArrays);
    if (s.bindings) copy.bindings = new Map(s.bindings);
    if (s.arrayRefs) copy.arrayRefs = cloneRefMap(s.arrayRefs);
    if (s.propOrigins) copy.propOrigins = clonePropOriginMap(s.propOrigins);
    if (s.maybeUndefined) copy.maybeUndefined = new Map(s.maybeUndefined);
    if (s.maybeNonCallable) copy.maybeNonCallable = new Map(s.maybeNonCallable);
    return copy;
  });
}

function joinCapturedEnv(a, b) {
  const isCron = Boolean(a[0] && 'bindings' in a[0]);
  const joined = isCron ? joinCronScopes(a, b) : joinScopes(a, b);
  const envSig = isCron ? capturedCronSignature(joined) : capturedRawSignature(joined);
  return { envScopes: joined, envSig };
}

function mergeEqualLengthEntryPair(cur, e) {
  let next = cur;
  if (cur.envScopes && e.envScopes && cur.envScopes.length === e.envScopes.length) {
    const merged = joinCapturedEnv(cur.envScopes, e.envScopes);
    next = { ...next, envScopes: merged.envScopes, envSig: merged.envSig };
  }
  if ((cur.boundArgs?.length || 0) === (e.boundArgs?.length || 0) && cur.boundArgs?.length) {
    const boundArgs = mergeSnapListsByIndex(cur.boundArgs, e.boundArgs);
    next = { ...next, boundArgs, boundSig: boundArgs.map(snapCacheTag).join(';') };
  }
  return next;
}

function insertFnEntry(out, e) {
  if (!e) return;
  const idx = out.findIndex(
    (u) => sameFnKey(u, e) && (u.boundArgs?.length || 0) === (e.boundArgs?.length || 0),
  );
  if (idx < 0) { out.push(e); return; }
  if (isSameFnEntry(out[idx], e)) return;
  const cur = out[idx];
  const sameEnvShape = Boolean(cur.envScopes) === Boolean(e.envScopes)
    && (!cur.envScopes || cur.envScopes.length === e.envScopes.length);
  if (sameEnvShape) {
    out[idx] = mergeEqualLengthEntryPair(cur, e);
    return;
  }
  if (!out.some((u) => isSameFnEntry(u, e))) out.push(e);
}

function setLocalFns(scope, name, entries) {
  scope.localFns.set(name, mergeUniqueFnLists([], entries));
}

function addLocalFns(scope, name, entries) {
  if (!entries?.length) return;
  scope.localFns.set(name, mergeUniqueFnLists(scope.localFns.get(name) || [], entries));
}

function mergeUniqueFnLists(a, b) {
  if (!b?.length) return a || [];
  const out = [...(a || [])];
  for (const e of b) insertFnEntry(out, e);
  return out;
}

function staticArrayIndex(expr) {
  if (!isMemberLike(expr) || !expr.computed) return -1;
  if (expr.property?.type === 'NumericLiteral' && Number.isInteger(expr.property.value) && expr.property.value >= 0) {
    return expr.property.value;
  }
  const str = staticStringValue(expr.property);
  return str && /^\d+$/.test(str) ? Number(str) : -1;
}

function lookupIndexedList(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].indexedOrigins.has(name)) return scopes[i].indexedOrigins.get(name);
  }
  return null;
}

let nextScopeId = 1;
let nextArrayRefId = 1;
const astArrayRefIds = new WeakMap();

function getAstArrayRefId(node) {
  let id = astArrayRefIds.get(node);
  if (!id) {
    id = `n:${nextArrayRefId}`;
    nextArrayRefId += 1;
    astArrayRefIds.set(node, id);
  }
  return id;
}

function cloneNonEmptySet(set) {
  return set?.size ? new Set(set) : null;
}

function cloneRefMap(src) {
  return src?.size ? new Map(Array.from(src.entries(), ([k, v]) => [k, new Set(v)])) : new Map();
}

function unionRefSets(a, b) {
  if (!a?.size && !b?.size) return null;
  const out = new Set();
  if (a) for (const id of a) out.add(id);
  if (b) for (const id of b) out.add(id);
  return out.size ? out : null;
}

function mergeRefMaps(dst, src) {
  if (!src?.size) return;
  for (const [k, v] of src.entries()) {
    if (v?.size) dst.set(k, unionRefSets(dst.get(k), v));
  }
}

function refMapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, s] of a.entries()) {
    const bs = b.get(k);
    if (!bs || s.size !== bs.size) return false;
    for (const id of s) if (!bs.has(id)) return false;
  }
  return true;
}

const UNKNOWN_OBJ_REF = '\0unknown';

function isExactObjRefPair(targetRefs, slotRefs) {
  return Boolean(
    targetRefs?.size === 1
    && slotRefs?.size === 1
    && !targetRefs.has(UNKNOWN_OBJ_REF)
    && !slotRefs.has(UNKNOWN_OBJ_REF),
  );
}

function joinBranchObjRefs(a, b) {
  const hasA = Boolean(a?.size);
  const hasB = Boolean(b?.size);
  if (!hasA && !hasB) return null;
  if (hasA && hasB) return unionRefSets(a, b);
  const out = new Set(hasA ? a : b);
  out.add(UNKNOWN_OBJ_REF);
  return out;
}

function setsIntersect(a, b) {
  if (!a?.size || !b?.size) return false;
  for (const id of a) if (id !== UNKNOWN_OBJ_REF && b.has(id)) return true;
  return false;
}

function refSetTag(set) {
  return set?.size ? [...set].sort().join(',') : '';
}

function lookupArrayRefs(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].arrayRefs?.has(name)) return scopes[i].arrayRefs.get(name);
    if (scopes[i].indexedOrigins?.has(name)) return null;
  }
  return null;
}

function resolveBranchArrayRefs(scopes, cur, callIndexedSource) {
  if (cur.type === 'ConditionalExpression') {
    return unionRefSets(
      resolveExprArrayRefs(scopes, cur.consequent, callIndexedSource),
      resolveExprArrayRefs(scopes, cur.alternate, callIndexedSource),
    );
  }
  if (cur.type === 'LogicalExpression') {
    if (cur.operator === '&&') {
      return resolveExprArrayRefs(scopes, cur.right, callIndexedSource);
    }
    if (cur.operator === '||' || cur.operator === '??') {
      return unionRefSets(
        resolveExprArrayRefs(scopes, cur.left, callIndexedSource),
        resolveExprArrayRefs(scopes, cur.right, callIndexedSource),
      );
    }
  }
  return null;
}

function isInPlaceArrayReturnMethod(callee) {
  return isNamedProp(callee, 'reverse') || isNamedProp(callee, 'sort') || isNamedProp(callee, 'fill');
}

function resolveExprArrayRefs(scopes, expr, callIndexedSource = null) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur) return null;
  if (isCallLike(cur) && isInPlaceArrayReturnMethod(cur.callee)) {
    return resolveExprArrayRefs(scopes, cur.callee.object, callIndexedSource);
  }
  if (cur.type === 'ArrayExpression' || isArrayCopyCall(cur)) return new Set([getAstArrayRefId(cur)]);
  const refKey = identOrThisName(cur);
  if (refKey) return cloneNonEmptySet(lookupArrayRefs(scopes, refKey));
  if (cur.type === 'ConditionalExpression' || cur.type === 'LogicalExpression') {
    return resolveBranchArrayRefs(scopes, cur, callIndexedSource);
  }
  return cloneNonEmptySet(
    lookupPropOrigin(scopes, cur, callIndexedSource)?.arrayRefs
    || lookupIndexedOrigin(scopes, cur, callIndexedSource)?.arrayRefs,
  );
}

function collectAliasedTargets(scopes, targetRefs, fallbackOwner, fallbackName) {
  const out = [];
  const seen = new Set();
  if (targetRefs?.size) {
    for (const scope of scopes) {
      for (const [name, refs] of scope.arrayRefs.entries()) {
        if (!setsIntersect(refs, targetRefs)) continue;
        const key = `${scope.scopeId}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ scope, name, isExact: isExactObjRefPair(targetRefs, refs) });
      }
    }
  }
  if (!out.length && fallbackOwner && fallbackName) {
    out.push({ scope: fallbackOwner, name: fallbackName, isExact: true });
  }
  return out;
}

function snapshotArrayPushReceiver(callee, scopes, findOwnerFn, callIndexedSource) {
  if (!isNamedProp(callee, 'push')) return null;
  const obj = callee.object;
  const refs = resolveExprArrayRefs(scopes, obj, callIndexedSource);
  const name = identOrThisName(obj);
  if (!refs?.size && !name) return null;
  return {
    obj,
    refs,
    fallbackOwner: name ? findOwnerFn(scopes, name) : null,
    fallbackName: name,
  };
}

function snapshotArrayPopShiftReceiver(callee, scopes, findOwnerFn, callIndexedSource, makeSnap, lookupList) {
  const method = isNamedProp(callee, 'pop') ? 'pop' : (isNamedProp(callee, 'shift') ? 'shift' : null);
  if (!method) return null;
  const obj = callee.object;
  const refs = resolveExprArrayRefs(scopes, obj, callIndexedSource);
  const name = identOrThisName(obj);
  return {
    method,
    obj,
    refs,
    preElems: collectArrayElementSnaps(obj, makeSnap, lookupList, callIndexedSource, scopes),
    fallbackOwner: name ? findOwnerFn(scopes, name) : null,
    fallbackName: name,
  };
}

const ARRAY_TRANSFORM_METHODS = new Set(['reverse', 'sort', 'unshift', 'splice', 'fill']);

function snapshotArrayTransformReceiver(callee, scopes, findOwnerFn, callIndexedSource, makeSnap, lookupList) {
  if (!isMemberLike(callee)) return null;
  const method = memberPropName(callee);
  if (!ARRAY_TRANSFORM_METHODS.has(method)) return null;
  const obj = callee.object;
  const refs = resolveExprArrayRefs(scopes, obj, callIndexedSource);
  const name = identOrThisName(obj);
  return {
    method,
    obj,
    refs,
    preElems: collectArrayElementSnaps(obj, makeSnap, lookupList, callIndexedSource, scopes),
    fallbackOwner: name ? findOwnerFn(scopes, name) : null,
    fallbackName: name,
  };
}

function resolveReceiverPostArgElems(recv, scopes, makeSnap, lookupList, callIndexedSource) {
  const sameRecv = Boolean(
    recv.refs?.size && setsIntersect(recv.refs, resolveExprArrayRefs(scopes, recv.obj, callIndexedSource)),
  );
  const elems = sameRecv
    ? collectArrayElementSnaps(recv.obj, makeSnap, lookupList, callIndexedSource, scopes)
    : (recv.preElems || []);
  return { elems, allowFallback: !recv.refs?.size || sameRecv };
}

function computePopShiftOutcome(list, method) {
  if (!list?.length) return { popped: null, remaining: [] };
  if (method === 'shift') {
    return {
      popped: toCleanIndexedSnap(list[0]),
      remaining: list[0]?.isTailSummary ? [list[0]] : list.slice(1),
    };
  }
  const firstVarIdx = list.findIndex((s) => s?.isTailSummary || s?.canInsertBefore);
  if (firstVarIdx < 0) {
    return { popped: toCleanIndexedSnap(list[list.length - 1]), remaining: list.slice(0, -1) };
  }
  const popped = toCleanIndexedSnap(mergeIterableElementSnaps(list.slice(Math.max(0, firstVarIdx - 1))));
  if (list.some((s) => s?.isTailSummary)) return { popped, remaining: list.slice() };
  const remaining = list.slice(0, -1);
  if (remaining.length) remaining[remaining.length - 1] = { ...remaining[remaining.length - 1], canInsertBefore: true };
  return { popped, remaining };
}

function snapshotArrayElemTargetRefs(leftExpr, scopes, callIndexedSource) {
  if (!isMemberLike(leftExpr) || !leftExpr.computed) return null;
  if (staticArrayIndex(leftExpr) < 0 && !isDynamicComputedIndex(leftExpr)) return null;
  return resolveExprArrayRefs(scopes, leftExpr.object, callIndexedSource);
}

let nextObjRefId = 1;
const astObjRefIds = new WeakMap();

function getAstObjRefId(node) {
  let id = astObjRefIds.get(node);
  if (!id) {
    id = `o:${nextObjRefId}`;
    nextObjRefId += 1;
    astObjRefIds.set(node, id);
  }
  return id;
}

function cloneObjRefMap(src) {
  return src?.size ? new Map(src) : new Map();
}

function mergeObjRefMaps(dst, src) {
  if (!dst?.size && !src?.size) return;
  const keys = new Set([...(dst ? dst.keys() : []), ...(src ? src.keys() : [])]);
  for (const k of keys) {
    const dv = dst.get(k);
    const sv = src?.get(k);
    if (dv === sv) continue;
    const joined = joinBranchObjRefs(dv, sv);
    if (joined?.size) dst.set(k, joined);
    else dst.delete(k);
  }
}

function setsHaveSameElements(a, b) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function objRefMapsEqual(a, b) {
  if (a === b) return true;
  if ((a?.size || 0) !== (b?.size || 0)) return false;
  if (!a?.size) return true;
  for (const [k, s] of a.entries()) {
    if (!setsHaveSameElements(s, b.get(k))) return false;
  }
  return true;
}

function lookupObjRefs(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].objRefs?.has(name)) return scopes[i].objRefs.get(name);
    if (scopes[i].indexedOrigins?.has(name)) return null;
  }
  return null;
}

function resolveBranchObjRefs(scopes, cur, callIndexedSource) {
  if (cur.type === 'ConditionalExpression') {
    return joinBranchObjRefs(
      resolveExprObjRefs(scopes, cur.consequent, callIndexedSource),
      resolveExprObjRefs(scopes, cur.alternate, callIndexedSource),
    );
  }
  if (cur.type === 'LogicalExpression') {
    if (cur.operator === '&&') {
      const r = resolveExprObjRefs(scopes, cur.right, callIndexedSource);
      return r?.size ? joinBranchObjRefs(r, null) : null;
    }
    if (cur.operator === '||' || cur.operator === '??') {
      return joinBranchObjRefs(
        resolveExprObjRefs(scopes, cur.left, callIndexedSource),
        resolveExprObjRefs(scopes, cur.right, callIndexedSource),
      );
    }
  }
  return null;
}

function resolveExprObjRefs(scopes, expr, callIndexedSource = null) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur) return null;
  if (cur.type === 'ObjectExpression') return new Set([getAstObjRefId(cur)]);
  const refKey = identOrThisName(cur);
  if (refKey) return cloneNonEmptySet(lookupObjRefs(scopes, refKey));
  if (cur.type === 'ConditionalExpression' || cur.type === 'LogicalExpression') {
    return resolveBranchObjRefs(scopes, cur, callIndexedSource);
  }
  if (isCallLike(cur) && isObjectAssignCallee(cur.callee) && cur.arguments?.[0]) {
    return resolveExprObjRefs(scopes, cur.arguments[0], callIndexedSource);
  }
  if (isCallLike(cur)) {
    const callObjRefs = callIndexedSource?.rawObjRefs?.get(cur);
    if (callObjRefs?.size) return cloneNonEmptySet(callObjRefs);
  }
  if (isMemberLike(cur)) {
    return cloneNonEmptySet(
      lookupPropOrigin(scopes, cur, callIndexedSource)?.objRefs
      || lookupIndexedOrigin(scopes, cur, callIndexedSource)?.objRefs,
    );
  }
  return null;
}

function collectAliasedObjTargets(scopes, targetRefs, fallbackOwner, fallbackName) {
  const out = [];
  const seen = new Set();
  if (targetRefs?.size) {
    for (const scope of scopes) {
      for (const [name, refs] of (scope.objRefs || []).entries()) {
        if (!setsIntersect(refs, targetRefs)) continue;
        const key = `${scope.scopeId}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ scope, name, isExact: isExactObjRefPair(targetRefs, refs) });
      }
    }
  }
  if (!out.length && fallbackOwner && fallbackName) {
    out.push({ scope: fallbackOwner, name: fallbackName, isExact: true });
  }
  return out;
}

function snapshotObjPropTargetRefs(leftExpr, scopes, callIndexedSource) {
  if (!isMemberLike(leftExpr)) return null;
  return resolveExprObjRefs(scopes, leftExpr.object, callIndexedSource);
}

const MAX_PROP_DEPTH = 3;
const MAX_PROP_KEYS = 16;
const MAX_INTERESTING_PROP_KEYS = 256;
const PROP_OVERFLOW_KEY = '\0overflow';

const CLEAN_DEF_PROP_SNAP = Object.freeze({
  isCleanProp: true,
  isRawResp: false,
  isRawContent: false,
  isTailSummary: false,
  maybeUndefined: false,
  canInsertBefore: false,
  maybeNonCallable: false,
  kind: 0,
  fns: Object.freeze([]),
  getters: null,
  indexed: null,
  props: null,
  arrayRefs: null,
  objRefs: null,
});

const CLEAN_UNDEF_PROP_SNAP = Object.freeze({
  ...CLEAN_DEF_PROP_SNAP,
  maybeUndefined: true,
});

function extractStaticLengthInt(snap, key) {
  if (key !== 'length') return undefined;
  if (snap?.staticInt !== undefined) return snap.staticInt;
  const val = snap?.expr ? staticSignedInt(snap.expr) : null;
  return val !== null ? val : undefined;
}

function makeCleanPropSnap(snap, key = null) {
  const base = snap && !snap.maybeUndefined && !(snap.expr && isUndefinedExpr(snap.expr))
    ? CLEAN_DEF_PROP_SNAP
    : CLEAN_UNDEF_PROP_SNAP;
  const refs = cloneNonEmptySet(snap?.objRefs);
  const staticInt = extractStaticLengthInt(snap, key);
  if (!refs && staticInt === undefined) return base;
  const out = { ...base };
  if (refs) out.objRefs = refs;
  if (staticInt !== undefined) out.staticInt = staticInt;
  return out;
}

function propMapHasInteresting(m) {
  if (!m?.size) return false;
  for (const v of m.values()) {
    if (isInterestingPropSnap(v)) return true;
  }
  return false;
}

function isInterestingPropSnap(s) {
  return Boolean(s && (
    s.isRawResp || s.isRawContent || s.kind || (s.fns && s.fns.length) || (s.getters && s.getters.length)
    || (s.indexed && s.indexed.length) || propMapHasInteresting(s.props) || (s.arrayRefs && s.arrayRefs.size)
  ));
}

function isTrackedPropSnap(s) {
  return Boolean(s && (s.isCleanProp || isInterestingPropSnap(s)));
}

function setPropMapEntry(out, key, val) {
  if (isInterestingPropSnap(val)) {
    if (out.has(key)) { out.set(key, val); return; }
    if (out.size >= MAX_PROP_KEYS) {
      for (const [ek, ev] of out.entries()) {
        if (ev?.isCleanProp) { out.delete(ek); break; }
      }
    }
    if (out.size < MAX_INTERESTING_PROP_KEYS) { out.set(key, val); return; }
    const prev = out.get(PROP_OVERFLOW_KEY);
    out.set(PROP_OVERFLOW_KEY, prev ? mergeTwoSnaps(prev, val) : toCleanIndexedSnap(val));
    return;
  }
  if (val?.isCleanProp && (out.has(key) || out.size < MAX_PROP_KEYS)) out.set(key, val);
}

function cloneSinglePropMap(m, depth = 0) {
  if (!m?.size || depth >= MAX_PROP_DEPTH) return null;
  const out = new Map();
  for (const [k, v] of m.entries()) {
    if (v?.isCleanProp) setPropMapEntry(out, k, v);
    else if (isTrackedPropSnap(v)) setPropMapEntry(out, k, toCleanIndexedSnap(v, false, depth + 1));
  }
  return out.size ? out : null;
}

function mergeTwoCleanProps(av, bv) {
  const base = (av.maybeUndefined || bv.maybeUndefined) ? CLEAN_UNDEF_PROP_SNAP : CLEAN_DEF_PROP_SNAP;
  const refs = joinBranchObjRefs(av.objRefs, bv.objRefs);
  const staticInt = (av.staticInt !== undefined && bv.staticInt !== undefined)
    ? Math.max(av.staticInt, bv.staticInt)
    : undefined;
  if (!refs && staticInt === undefined) return base;
  const out = { ...base };
  if (refs) out.objRefs = refs;
  if (staticInt !== undefined) out.staticInt = staticInt;
  return out;
}

function mergeTwoPropValues(av, bv, depth) {
  if (av && bv) {
    if (isInterestingPropSnap(av) || isInterestingPropSnap(bv)) return mergeTwoSnaps(av, bv, depth + 1);
    if (av.isCleanProp && bv.isCleanProp) return mergeTwoCleanProps(av, bv);
    return null;
  }
  const single = av || bv;
  if (isInterestingPropSnap(single)) {
    const clean = toCleanIndexedSnap(single, false, depth + 1);
    return clean.objRefs?.size ? { ...clean, objRefs: joinBranchObjRefs(clean.objRefs, null) } : clean;
  }
  if (single?.objRefs?.size) return { ...CLEAN_UNDEF_PROP_SNAP, objRefs: joinBranchObjRefs(single.objRefs, null) };
  return null;
}

function mergeSinglePropMaps(a, b, depth = 0) {
  if (depth >= MAX_PROP_DEPTH || (!a?.size && !b?.size)) return null;
  const keys = new Set([...(a ? a.keys() : []), ...(b ? b.keys() : [])]);
  const out = new Map();
  for (const k of keys) {
    const merged = mergeTwoPropValues(a?.get(k), b?.get(k), depth);
    if (merged) setPropMapEntry(out, k, merged);
  }
  return out.size ? out : null;
}

function cleanPropTag(v) {
  const lenTag = v.staticInt !== undefined ? `L${v.staticInt}` : '';
  return `${v.maybeUndefined ? 'CU' : 'CD'}${lenTag}`;
}

function propMapCacheTag(m) {
  if (!m?.size) return '';
  const items = [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => (
    v?.isCleanProp ? `${k}:${cleanPropTag(v)}` : `${k}:${snapCacheTag(v)}`
  ));
  return `{${items.join(',')}}`;
}

function clonePropOriginMap(src) {
  return src?.size ? new Map(src) : new Map();
}

function mergePropOriginMaps(dst, src) {
  if (!dst?.size && !src?.size) return;
  if (dst?.size) {
    for (const [k, dm] of Array.from(dst.entries())) {
      const sm = src?.get(k);
      if (dm === sm) continue;
      const merged = mergeSinglePropMaps(dm, sm);
      if (merged?.size) dst.set(k, merged);
      else dst.delete(k);
    }
  }
  if (!src?.size) return;
  for (const [k, sm] of src.entries()) {
    if (dst.has(k)) continue;
    const merged = mergeSinglePropMaps(null, sm);
    if (merged?.size) dst.set(k, merged);
  }
}

function cleanPropValuesEqual(av, bv) {
  return Boolean(av.maybeUndefined) === Boolean(bv.maybeUndefined)
    && av.staticInt === bv.staticInt
    && setsHaveSameElements(av.objRefs, bv.objRefs);
}

function singlePropMapsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, av] of a.entries()) {
    const bv = b.get(k);
    if (av === bv) continue;
    if (!bv) return false;
    if (av.isCleanProp && bv.isCleanProp) {
      if (!cleanPropValuesEqual(av, bv)) return false;
      continue;
    }
    if (av.isCleanProp || bv.isCleanProp || snapCacheTag(av) !== snapCacheTag(bv)) return false;
  }
  return true;
}

function propOriginMapsEqual(a, b) {
  if (a === b) return true;
  const as = a?.size || 0;
  const bs = b?.size || 0;
  if (as !== bs) return false;
  if (!as) return true;
  for (const [k, m] of a.entries()) {
    if (!singlePropMapsEqual(m, b.get(k))) return false;
  }
  return true;
}

function lookupPropMap(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].propOrigins?.has(name)) return scopes[i].propOrigins.get(name);
    if (scopes[i].indexedOrigins?.has(name)) return null;
  }
  return null;
}

function lookupCallProps(callIndexedSource, expr) {
  if (!callIndexedSource?.propsMap || !isCallLike(expr)) return null;
  return callIndexedSource.propsMap.get(expr) || null;
}

function recordCallReturnProps(callIndexedSource, callNode, propsMap) {
  if (!callIndexedSource?.propsMap || !callNode || !propsMap?.size) return;
  const existing = callIndexedSource.propsMap.get(callNode);
  const next = existing ? mergeSinglePropMaps(existing, propsMap) : cloneSinglePropMap(propsMap);
  if (next?.size) callIndexedSource.propsMap.set(callNode, next);
  else callIndexedSource.propsMap.delete(callNode);
}

function resolveBranchPropMap(scopes, cur, callIndexedSource) {
  if (cur.type === 'ConditionalExpression') {
    return mergeSinglePropMaps(
      resolveObjectPropMap(scopes, cur.consequent, callIndexedSource),
      resolveObjectPropMap(scopes, cur.alternate, callIndexedSource),
    );
  }
  if (cur.type === 'LogicalExpression') {
    if (cur.operator === '&&') return resolveObjectPropMap(scopes, cur.right, callIndexedSource);
    if (cur.operator === '||' || cur.operator === '??') {
      return mergeSinglePropMaps(
        resolveObjectPropMap(scopes, cur.left, callIndexedSource),
        resolveObjectPropMap(scopes, cur.right, callIndexedSource),
      );
    }
  }
  return null;
}

function resolveObjectPropMap(scopes, objExpr, callIndexedSource = null) {
  const obj = unwrapPromisePassthrough(objExpr);
  if (!obj) return null;
  const refKey = identOrThisName(obj);
  if (refKey) return lookupPropMap(scopes, refKey);
  if (obj.type === 'ObjectExpression') return callIndexedSource?.objPropSnaps?.get(obj) || null;
  if (obj.type === 'ConditionalExpression' || obj.type === 'LogicalExpression') {
    return resolveBranchPropMap(scopes, obj, callIndexedSource);
  }
  if (isCallLike(obj)) return lookupCallProps(callIndexedSource, obj);
  if (isMemberLike(obj)) {
    return lookupPropOrigin(scopes, obj, callIndexedSource)?.props
      || lookupIndexedOrigin(scopes, obj, callIndexedSource)?.props
      || null;
  }
  return null;
}

function lookupPropOrigin(scopes, expr, callIndexedSource = null) {
  if (!isMemberLike(expr)) return null;
  if (callIndexedSource?.memberReadSnaps?.size) {
    const readSnap = callIndexedSource.memberReadSnaps.get(expr);
    if (readSnap) return readSnap;
  }
  const propName = memberPropName(expr);
  if (!propName) return null;
  const map = resolveObjectPropMap(scopes, expr.object, callIndexedSource);
  return map?.get(propName) || map?.get(PROP_OVERFLOW_KEY) || null;
}

function overlayPropMap(dst, src) {
  if (!src?.size) return;
  for (const [k, v] of src.entries()) {
    setPropMapEntry(dst, k, v);
  }
}

function clearOverwrittenObjProps(out, expr, snapProps) {
  if (expr?.type !== 'ObjectExpression') return;
  for (const prop of expr.properties || []) {
    if (prop.type !== 'ObjectProperty' && prop.type !== 'ObjectMethod') continue;
    const k = propKeyName(prop);
    if (k && !snapProps?.has(k)) out.delete(k);
  }
}

function mergeObjectAssignProps(argSnaps) {
  if (!argSnaps?.length) return null;
  const out = cloneSinglePropMap(argSnaps[0]?.props) || new Map();
  for (const snap of argSnaps.slice(1)) {
    clearOverwrittenObjProps(out, snap.expr, snap.props);
    overlayPropMap(out, snap.props);
  }
  return out.size ? out : null;
}

function stripGettersFromSnap(snap, key = null) {
  if (!snap?.getters?.length) return snap;
  const clean = toCleanIndexedSnap({ ...snap, getters: null });
  return isInterestingPropSnap(clean) ? clean : makeCleanPropSnap(clean, key);
}

function stripGettersFromPropMap(src) {
  if (!src?.size) return src;
  const out = new Map();
  for (const [k, v] of src.entries()) setPropMapEntry(out, k, stripGettersFromSnap(v, k));
  return out.size ? out : null;
}

function makeObjMethodPropSnap(prop, depthSum, snapDepth = 0) {
  if (prop.kind === 'method') return toCleanIndexedSnap({ fns: [{ node: prop, depth: depthSum }] }, false, snapDepth);
  if (prop.kind === 'get') return toCleanIndexedSnap({ fns: [], getters: [{ node: prop, depth: depthSum }] }, false, snapDepth);
  return null;
}

function collectObjectLiteralPropMap(cur, makeSnap, scopes, callIndexedSource, depth) {
  const cached = callIndexedSource?.objPropSnaps?.get(cur);
  if (cached) return cloneSinglePropMap(cached, depth);
  const out = new Map();
  for (const prop of cur.properties || []) {
    if (prop.type === 'SpreadElement') {
      overlayPropMap(out, stripGettersFromPropMap(collectObjectPropSnaps(prop.argument, makeSnap, scopes, callIndexedSource, depth + 1)));
    } else if (prop.type === 'ObjectProperty') {
      const key = propKeyName(prop);
      if (!key) continue;
      const snap = makeSnap(prop.value);
      const clean = toCleanIndexedSnap(snap, false, depth + 1);
      setPropMapEntry(out, key, isInterestingPropSnap(clean) ? clean : makeCleanPropSnap(snap, key));
    } else if (prop.type === 'ObjectMethod') {
      const key = propKeyName(prop);
      if (!key || prop.kind === 'set') continue;
      const methodSnap = makeObjMethodPropSnap(prop, scopes.length, depth + 1);
      if (methodSnap) setPropMapEntry(out, key, methodSnap);
    }
  }
  return out.size ? out : null;
}

function collectObjectPropSnaps(expr, makeSnap, scopes, callIndexedSource = null, depth = 0) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur || depth >= MAX_PROP_DEPTH) return null;
  const refKey = identOrThisName(cur);
  if (refKey) return cloneSinglePropMap(lookupPropMap(scopes, refKey), depth);
  if (cur.type === 'ObjectExpression') return collectObjectLiteralPropMap(cur, makeSnap, scopes, callIndexedSource, depth);
  if (isCallLike(cur)) return cloneSinglePropMap(lookupCallProps(callIndexedSource, cur), depth);
  if (isMemberLike(cur)) {
    const snap = lookupPropOrigin(scopes, cur, callIndexedSource) || lookupIndexedOrigin(scopes, cur, callIndexedSource);
    if (snap?.props?.size) return cloneSinglePropMap(snap.props, depth);
    if (callIndexedSource?.isAnthropic && isNamedProp(cur, 'messages') && !isTwilioMessagesReceiver(cur)) {
      return new Map([
        ['create', toCleanIndexedSnap({ fns: [{ node: RAW_SDK_CREATE_FN, depth: 0 }] })],
        ['stream', toCleanIndexedSnap({ fns: [{ node: RAW_SDK_STREAM_FN, depth: 0 }] })],
      ]);
    }
    return null;
  }
  if (cur.type === 'ConditionalExpression' || cur.type === 'LogicalExpression') {
    return cloneSinglePropMap(resolveBranchPropMap(scopes, cur, callIndexedSource), depth);
  }
  return null;
}

function updatePropMapEntry(existing, propName, snap, isDirectEqual) {
  const clean = toCleanIndexedSnap(snap);
  const interesting = isInterestingPropSnap(clean);
  if (!isDirectEqual && !interesting) return existing;
  const next = existing ? new Map(existing) : new Map();
  if (isDirectEqual) {
    setPropMapEntry(next, propName, interesting ? clean : makeCleanPropSnap(snap, propName));
  } else {
    const prev = next.get(propName);
    setPropMapEntry(next, propName, prev ? mergeTwoSnaps(prev, clean) : clean);
  }
  return next.size ? next : null;
}

function updatePropOriginField(owner, varName, propName, snap, isDirectEqual) {
  if (!owner || !varName || !propName) return;
  const existing = owner.propOrigins.get(varName);
  const next = updatePropMapEntry(existing, propName, snap, isDirectEqual);
  if (next === existing) return;
  if (next?.size) owner.propOrigins.set(varName, next);
  else owner.propOrigins.delete(varName);
}

function finalizeMutatedSnap(snap) {
  const next = { ...snap };
  next.isCleanProp = !isInterestingPropSnap(next);
  return next;
}

function clearSnapRawResp(snap) {
  if (!snap) return snap;
  const nextProps = snap.props?.has('content')
    ? updatePropMapEntry(snap.props, 'content', { fns: [] }, true)
    : snap.props;
  return finalizeMutatedSnap({ ...snap, isRawResp: false, props: nextProps });
}

function clearPropMapRawResp(propMap, propName) {
  if (!propMap?.has(propName)) return null;
  const next = new Map(propMap);
  next.set(propName, clearSnapRawResp(propMap.get(propName)));
  return next;
}

function updateSnapPropField(snap, propName, valSnap, isDirectEqual) {
  const nextProps = updatePropMapEntry(snap.props, propName, valSnap, isDirectEqual);
  if (nextProps === snap.props) return snap;
  return finalizeMutatedSnap({ ...snap, props: nextProps });
}

function updateSnapContentProp(snap, isRawContent, valSnap, isDirectEqual) {
  const nextRaw = isDirectEqual ? isRawContent : Boolean(snap.isRawResp || isRawContent);
  const nextProps = updatePropMapEntry(snap.props, 'content', valSnap, isDirectEqual);
  return finalizeMutatedSnap({ ...snap, isRawResp: nextRaw, props: nextProps });
}

function updateSnapScheduleProp(snap, rhsIsFn, valSnap, isDirectEqual) {
  const curKind = snap.kind || 0;
  const nextKind = isDirectEqual
    ? (rhsIsFn ? (curKind | CRON_OBJ) : (curKind & ~CRON_OBJ))
    : (rhsIsFn ? (curKind | CRON_OBJ) : curKind);
  const nextProps = updatePropMapEntry(snap.props, 'schedule', valSnap, isDirectEqual);
  return finalizeMutatedSnap({ ...snap, kind: nextKind, props: nextProps });
}

function mergeSnapObjectAssignProps(prevProps, mergedProps, isExact) {
  if (isExact) return mergedProps?.size ? cloneSinglePropMap(mergedProps) : null;
  if (!mergedProps?.size) return prevProps || null;
  return mergeSinglePropMaps(prevProps, mergedProps);
}

function updateSnapObjectAssignAnthropic(snap, hasRaw, mergedProps, isExact) {
  const nextRaw = isExact ? hasRaw : Boolean(snap.isRawResp || hasRaw);
  const nextProps = mergeSnapObjectAssignProps(snap.props, mergedProps, isExact);
  return finalizeMutatedSnap({ ...snap, isRawResp: nextRaw, props: nextProps });
}

function updateSnapObjectAssignCron(snap, hasCron, mergedProps, isExact) {
  const curKind = snap.kind || 0;
  const nextKind = isExact
    ? (hasCron ? (curKind | CRON_OBJ) : (curKind & ~CRON_OBJ))
    : (hasCron ? (curKind | CRON_OBJ) : curKind);
  const nextProps = mergeSnapObjectAssignProps(snap.props, mergedProps, isExact);
  return finalizeMutatedSnap({ ...snap, kind: nextKind, props: nextProps });
}

function mutateRefsInPropMap(propMap, refsField, targetRefs, updateSnap, depth = 0) {
  if (!propMap?.size || depth >= MAX_PROP_DEPTH) return propMap;
  let next = null;
  for (const [k, v] of propMap.entries()) {
    const updated = mutateRefsInSnap(v, refsField, targetRefs, updateSnap, depth + 1);
    if (updated === v) continue;
    if (!next) next = new Map(propMap);
    if (isTrackedPropSnap(updated)) next.set(k, updated);
    else next.delete(k);
  }
  return next || propMap;
}

function mutateRefsInList(list, refsField, targetRefs, updateSnap, depth = 0) {
  if (!list?.length || depth >= MAX_INDEXED_DEPTH) return list;
  let next = null;
  for (let i = 0; i < list.length; i += 1) {
    const updated = mutateRefsInSnap(list[i], refsField, targetRefs, updateSnap, depth + 1);
    if (updated === list[i]) continue;
    if (!next) next = list.slice();
    next[i] = updated;
  }
  return next || list;
}

function mutateRefsInSnap(snap, refsField, targetRefs, updateSnap, depth = 0) {
  if (!snap) return snap;
  let cur = snap;
  const nextProps = snap.props?.size ? mutateRefsInPropMap(snap.props, refsField, targetRefs, updateSnap, depth) : snap.props;
  const nextIndexed = snap.indexed?.length ? mutateRefsInList(snap.indexed, refsField, targetRefs, updateSnap, depth) : snap.indexed;
  if (nextProps !== snap.props || nextIndexed !== snap.indexed) {
    cur = finalizeMutatedSnap({ ...snap, props: nextProps, indexed: nextIndexed });
  }
  const refs = cur[refsField];
  if (refs && setsIntersect(refs, targetRefs)) {
    const isExact = refsField === 'objRefs'
      ? isExactObjRefPair(targetRefs, refs)
      : (targetRefs.size === 1 && refs.size === 1);
    cur = updateSnap(cur, isExact);
  }
  return cur;
}

function mutateNestedRefsInScopes(scopes, refsField, targetRefs, updateSnap) {
  if (!targetRefs?.size) return false;
  let touched = false;
  for (const scope of scopes) {
    for (const [name, propMap] of (scope.propOrigins || []).entries()) {
      const next = mutateRefsInPropMap(propMap, refsField, targetRefs, updateSnap, 0);
      if (next === propMap) continue;
      touched = true;
      if (next?.size) scope.propOrigins.set(name, next);
      else scope.propOrigins.delete(name);
    }
    for (const [name, list] of (scope.indexedOrigins || []).entries()) {
      const next = mutateRefsInList(list, refsField, targetRefs, updateSnap, 0);
      if (next === list) continue;
      touched = true;
      scope.indexedOrigins.set(name, next);
    }
  }
  return touched;
}

function mutateNestedObjRefsInScopes(scopes, targetRefs, updateSnap) {
  return mutateNestedRefsInScopes(scopes, 'objRefs', targetRefs, updateSnap);
}

function mutateNestedArrayRefsInScopes(scopes, targetRefs, updateSnap) {
  return mutateNestedRefsInScopes(scopes, 'arrayRefs', targetRefs, updateSnap);
}

function mutateIndexedTargets(scopes, recv, nextListFn, allowFallback = true) {
  if (!recv) return false;
  const { refs, fallbackOwner, fallbackName } = recv;
  const targets = collectAliasedTargets(
    scopes,
    refs,
    allowFallback ? fallbackOwner : null,
    allowFallback ? fallbackName : null,
  );
  for (const target of targets) {
    const prev = target.scope.indexedOrigins.get(target.name) || [];
    const next = nextListFn(prev);
    if (target.isExact && !lookupMaybeUndefined(scopes, target.name)) {
      target.scope.indexedOrigins.set(target.name, next);
    } else {
      target.scope.indexedOrigins.set(
        target.name,
        next.length ? mergeSnapListsByIndex(prev, next) : prev.slice(),
      );
    }
  }
  const nested = mutateNestedArrayRefsInScopes(scopes, refs, (s, isExact) => {
    const prev = s.indexed || [];
    const next = nextListFn(prev);
    const nextIdx = isExact ? next : (next.length ? mergeSnapListsByIndex(prev, next) : prev.slice());
    return finalizeMutatedSnap({ ...s, indexed: nextIdx.length ? nextIdx : null });
  });
  return Boolean(targets.length || nested);
}

function applyPopShiftToIndexedTargets(scopes, popShiftRecv, allowFallback = true) {
  if (!popShiftRecv) return false;
  return mutateIndexedTargets(
    scopes,
    popShiftRecv,
    (prev) => computePopShiftOutcome(prev, popShiftRecv.method).remaining,
    allowFallback,
  );
}

function applyArrayTransformToTargets(scopes, recv, nextListFn, allowFallback = true) {
  return mutateIndexedTargets(scopes, recv, nextListFn, allowFallback);
}

function resolvePropMapGetters(propMap, recvSnap, evalGettersFn) {
  if (!propMap?.size || !evalGettersFn) return propMap;
  let hasGetters = false;
  for (const v of propMap.values()) {
    if (v?.getters?.length) { hasGetters = true; break; }
  }
  if (!hasGetters) return propMap;
  const out = new Map();
  for (const [k, v] of propMap.entries()) {
    if (!v?.getters?.length) { out.set(k, v); continue; }
    const ret = evalGettersFn(v.getters, recvSnap);
    const clean = toCleanIndexedSnap(ret || { fns: [] });
    setPropMapEntry(out, k, isInterestingPropSnap(clean) ? clean : makeCleanPropSnap(clean, k));
  }
  return out.size ? out : null;
}

function applySpreadPropInWalk(prop, out, getters, walkFn, makeSnap, scopes, callIndexedSource, evalGetter) {
  walkFn(prop.argument);
  const srcMap = collectObjectPropSnaps(prop.argument, makeSnap, scopes, callIndexedSource);
  if (!srcMap?.size) return;
  const srcSnap = evalGetter ? makeSnap(prop.argument) : null;
  for (const [k, v] of srcMap.entries()) {
    getters.delete(k);
    if (v?.getters?.length && evalGetter) {
      const ret = evalGetter(v.getters, srcSnap);
      const clean = toCleanIndexedSnap(ret || { fns: [] });
      setPropMapEntry(out, k, isInterestingPropSnap(clean) ? clean : makeCleanPropSnap(clean, k));
    } else {
      setPropMapEntry(out, k, stripGettersFromSnap(v, k));
    }
  }
}

function applyDataPropInWalk(prop, out, getters, walkFn, makeSnap) {
  if (prop.computed && prop.key) walkFn(prop.key);
  walkFn(prop.value);
  const key = propKeyName(prop);
  if (!key) return;
  getters.delete(key);
  const snap = makeSnap(prop.value);
  const clean = toCleanIndexedSnap(snap);
  setPropMapEntry(out, key, isInterestingPropSnap(clean) ? clean : makeCleanPropSnap(snap, key));
}

function applyMethodPropInWalk(prop, out, getters, walkFn, depth) {
  walkFn(prop);
  const key = propKeyName(prop);
  if (!key || prop.kind === 'set') return;
  if (prop.kind === 'get') {
    getters.set(key, { node: prop, depth });
    return;
  }
  const methodSnap = makeObjMethodPropSnap(prop, depth);
  if (methodSnap) {
    setPropMapEntry(out, key, methodSnap);
    getters.delete(key);
  }
}

function evaluateLiteralGetters(getters, out, evalGetter) {
  if (!getters.size) return;
  for (const [key, entry] of getters.entries()) {
    setPropMapEntry(out, key, { fns: [], getters: [entry] });
  }
  if (!evalGetter) return;
  const passes = getters.size > 1 ? 2 : 1;
  for (let pass = 0; pass < passes; pass += 1) {
    const recvSnap = { fns: [], props: out };
    for (const [key, entry] of getters.entries()) {
      const ret = evalGetter([entry], recvSnap);
      const clean = toCleanIndexedSnap(ret || { fns: [] });
      setPropMapEntry(out, key, { ...clean, getters: [entry] });
    }
  }
}

function walkObjectExprIn(node, walkFn, makeSnap, scopes, callIndexedSource, evalGetter = null) {
  const out = new Map();
  const getters = new Map();
  for (const prop of node.properties || []) {
    if (prop.type === 'SpreadElement') {
      applySpreadPropInWalk(prop, out, getters, walkFn, makeSnap, scopes, callIndexedSource, evalGetter);
    } else if (prop.type === 'ObjectProperty') {
      applyDataPropInWalk(prop, out, getters, walkFn, makeSnap);
    } else if (prop.type === 'ObjectMethod') {
      applyMethodPropInWalk(prop, out, getters, walkFn, scopes.length);
    } else {
      walkFn(prop);
    }
  }
  evaluateLiteralGetters(getters, out, evalGetter);
  if (out.size && callIndexedSource?.objPropSnaps) callIndexedSource.objPropSnaps.set(node, out);
}

function buildRestPropMap(propMap, usedKeys) {
  if (!propMap?.size) return null;
  const out = new Map();
  for (const [k, v] of propMap.entries()) {
    if (!usedKeys.has(k) && isTrackedPropSnap(v)) out.set(k, v);
  }
  return out.size ? out : null;
}

function applyObjectPropsToPattern(pattern, propMap, setRestOwner, onTarget) {
  if (!propMap?.size || pattern?.type !== 'ObjectPattern') return;
  const usedKeys = new Set();
  for (const prop of pattern.properties || []) {
    if (prop.type === 'RestElement') {
      if (prop.argument?.type === 'Identifier') {
        const rest = buildRestPropMap(propMap, usedKeys);
        if (rest) setRestOwner(prop.argument.name, rest);
      }
      continue;
    }
    if (prop.type !== 'ObjectProperty') continue;
    const key = propKeyName(prop);
    if (!key) continue;
    usedKeys.add(key);
    const snap = propMap.get(key) || propMap.get(PROP_OVERFLOW_KEY);
    if (!snap) continue;
    const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
    onTarget(target, snap);
  }
}

function getIndexedSnapAt(list, idx) {
  if (!list || idx < 0) return null;
  if (idx < list.length) return list[idx] || null;
  const last = list[list.length - 1];
  return last?.isTailSummary ? last : null;
}

function sliceIndexedRest(list, idx) {
  if (!list || idx < 0) return [];
  if (idx < list.length) return boundIndexedOrigins(list.slice(idx));
  const last = list[list.length - 1];
  return last?.isTailSummary ? [last] : [];
}

function lookupCallIndexed(callIndexedSource, expr) {
  if (!callIndexedSource || !isCallLike(expr)) return null;
  const val = callIndexedSource.get(expr);
  if (!val) return null;
  return Array.isArray(val) ? val : (val.indexed || null);
}

function isDynamicComputedIndex(expr) {
  if (!isMemberLike(expr) || !expr.computed) return false;
  if (staticArrayIndex(expr) >= 0) return false;
  if (staticStringValue(expr.property) !== null) return false;
  return expr.property?.type !== 'NumericLiteral';
}

function resolveIndexedObjectList(scopes, objExpr, callIndexedSource = null) {
  let obj = unwrapPromisePassthrough(objExpr);
  if (isPromiseStaticCall(obj, 'all')) obj = unwrapPromisePassthrough(obj.arguments[0]);
  if (isPromiseStaticCall(obj, 'allSettled')) {
    const inner = resolveIndexedObjectList(scopes, obj.arguments[0], callIndexedSource);
    return inner ? inner.map(wrapSettledElemSnap) : null;
  }
  if (!obj) return null;
  const refKey = identOrThisName(obj);
  if (refKey) return lookupIndexedList(scopes, refKey);
  if (obj.type === 'ArrayExpression') return callIndexedSource?.arraySnaps?.get(obj) || null;
  const nestedProp = lookupPropOrigin(scopes, obj, callIndexedSource);
  if (nestedProp?.indexed?.length) return nestedProp.indexed;
  const nested = lookupIndexedOrigin(scopes, obj, callIndexedSource);
  if (nested?.indexed?.length) return nested.indexed;
  return lookupCallIndexed(callIndexedSource, obj);
}

function lookupIndexedOrigin(scopes, expr, callIndexedSource = null) {
  const idx = staticArrayIndex(expr);
  const isDyn = idx < 0 && isDynamicComputedIndex(expr);
  if (idx < 0 && !isDyn) return null;
  const list = resolveIndexedObjectList(scopes, expr.object, callIndexedSource);
  if (!list?.length) return null;
  if (idx >= 0) return getIndexedSnapAt(list, idx);
  return toCleanIndexedSnap(mergeIterableElementSnaps(list));
}

function resolveFnAtom(expr, scopes, callReturnFns, callIndexedSource = null) {
  if (FUNC_NODE_TYPES.has(expr.type)) return [{ node: expr, depth: scopes.length }];
  const refKey = identOrThisName(expr);
  if (refKey) {
    const localEntries = lookupLocalFnEntries(scopes, refKey);
    if (localEntries.length || expr.type !== 'Identifier' || scopes.some((s) => s.localFns.has(expr.name))) {
      return localEntries;
    }
  }
  const propOrigin = lookupPropOrigin(scopes, expr, callIndexedSource);
  if (propOrigin?.fns?.length) return propOrigin.fns;
  const indexed = lookupIndexedOrigin(scopes, expr, callIndexedSource);
  if (indexed?.fns?.length) return indexed.fns;
  if (callReturnFns && isCallLike(expr)) {
    const retFns = callReturnFns.get(expr);
    if (retFns?.length) return retFns;
  }
  const sdkFn = resolveRawSdkMethodNode(expr, scopes, callIndexedSource);
  return sdkFn ? [{ node: sdkFn, depth: 0 }] : null;
}

function resolveFnNodes(expr, scopes, callReturnFns = null, callIndexedSource = null) {
  if (!expr) return [];
  const direct = resolveFnAtom(expr, scopes, callReturnFns, callIndexedSource);
  if (direct) return direct;
  const step = unwrapPromisePassthrough(expr);
  if (step !== expr) return resolveFnNodes(step, scopes, callReturnFns, callIndexedSource);
  if (expr.type === 'AssignmentExpression' && expr.operator === '=') return resolveFnNodes(expr.right, scopes, callReturnFns, callIndexedSource);
  if (expr.type === 'ConditionalExpression') {
    return mergeUniqueFnLists(
      resolveFnNodes(expr.consequent, scopes, callReturnFns, callIndexedSource),
      resolveFnNodes(expr.alternate, scopes, callReturnFns, callIndexedSource),
    );
  }
  if (expr.type === 'LogicalExpression') {
    if (expr.operator === '&&') return resolveFnNodes(expr.right, scopes, callReturnFns, callIndexedSource);
    if (expr.operator === '||' || expr.operator === '??') {
      return mergeUniqueFnLists(
        resolveFnNodes(expr.left, scopes, callReturnFns, callIndexedSource),
        resolveFnNodes(expr.right, scopes, callReturnFns, callIndexedSource),
      );
    }
  }
  if (expr.type === 'SequenceExpression') {
    return resolveFnNodes(expr.expressions?.[expr.expressions.length - 1], scopes, callReturnFns, callIndexedSource);
  }
  return [];
}

function recordCallReturnFns(callReturnFns, callNode, entries) {
  if (!callNode || !entries?.length) return;
  callReturnFns.set(callNode, mergeUniqueFnLists(callReturnFns.get(callNode) || [], entries));
}

function buildEntryBoundSig(boundArgs, boundThis) {
  const thisSig = boundThis ? `t=${snapCacheTag(boundThis)}|` : '';
  return `${thisSig}${boundArgs.map(snapCacheTag).join(';')}`;
}

function bindLocalFnEntries(entries, boundArgSnaps, boundThisSnap = null) {
  const cleanSnaps = (boundArgSnaps || []).map((s) => toCleanIndexedSnap(s));
  const cleanThis = boundThisSnap ? toCleanIndexedSnap(boundThisSnap) : null;
  return (entries || []).map((e) => {
    const boundThis = e.boundThis || (cleanThis ? boundSnapBindDepth(cleanThis, new Set([e.node]), 1) : null);
    const cleanBound = cleanSnaps.map((s) => boundSnapBindDepth(s, new Set([e.node]), 1));
    const merged = boundIndexedOrigins([...(e.boundArgs || []), ...cleanBound]);
    return { ...e, boundArgs: merged, boundThis, boundSig: buildEntryBoundSig(merged, boundThis) };
  });
}

function captureReturnFns(entries, scopes, captureDepth, cloneScopesFn, sigFn) {
  return (entries || []).map((e) => {
    const boundArgs = e.boundArgs?.length
      ? captureReturnIndexed(e.boundArgs, scopes, captureDepth, cloneScopesFn, sigFn)
      : e.boundArgs;
    const boundThis = e.boundThis
      ? captureReturnIndexed([e.boundThis], scopes, captureDepth, cloneScopesFn, sigFn)[0]
      : e.boundThis;
    const boundPatch = (boundArgs?.length || boundThis)
      ? { boundArgs, boundThis, boundSig: buildEntryBoundSig(boundArgs || [], boundThis) }
      : {};
    if (e.envScopes) {
      if (e.outerDepth <= captureDepth) return { ...e, ...boundPatch };
      const rawEnv = [...cloneScopesFn(scopes.slice(captureDepth, e.outerDepth)), ...cloneScopesFn(e.envScopes)];
      const envScopes = stripClosureEnvsFromScopes(rawEnv);
      return { ...e, ...boundPatch, outerDepth: captureDepth, envScopes, envSig: sigFn(envScopes) };
    }
    if (e.depth <= captureDepth) return { ...e, ...boundPatch };
    const envScopes = stripClosureEnvsFromScopes(cloneScopesFn(scopes.slice(captureDepth, e.depth)));
    return { ...e, ...boundPatch, outerDepth: captureDepth, envScopes, envSig: sigFn(envScopes) };
  });
}

function captureReturnSnapFields(s, scopes, captureDepth, cloneScopesFn, sigFn) {
  const fns = s.fns?.length ? captureReturnFns(s.fns, scopes, captureDepth, cloneScopesFn, sigFn) : s.fns;
  const getters = s.getters?.length ? captureReturnFns(s.getters, scopes, captureDepth, cloneScopesFn, sigFn) : s.getters;
  const indexed = s.indexed?.length ? captureReturnIndexed(s.indexed, scopes, captureDepth, cloneScopesFn, sigFn) : s.indexed;
  const props = s.props?.size ? captureReturnPropMap(s.props, scopes, captureDepth, cloneScopesFn, sigFn) : s.props;
  return (fns !== s.fns || getters !== s.getters || indexed !== s.indexed || props !== s.props)
    ? { ...s, fns, getters, indexed, props }
    : s;
}

function captureReturnPropMap(propMap, scopes, captureDepth, cloneScopesFn, sigFn) {
  if (!propMap?.size) return null;
  const out = new Map();
  for (const [k, s] of propMap.entries()) {
    if (s) out.set(k, captureReturnSnapFields(s, scopes, captureDepth, cloneScopesFn, sigFn));
  }
  return out.size ? out : null;
}

function captureReturnIndexed(list, scopes, captureDepth, cloneScopesFn, sigFn) {
  if (!list?.length) return null;
  return list.map((s) => (s ? captureReturnSnapFields(s, scopes, captureDepth, cloneScopesFn, sigFn) : s));
}

function recordCallReturnIndexed(callReturnIndexed, callNode, list) {
  if (!callReturnIndexed || !callNode || !list?.length) return;
  const prev = callReturnIndexed.get(callNode);
  callReturnIndexed.set(callNode, prev ? mergeSnapListsByIndex(prev, list) : list.slice());
}

function buildHelperCapturedScopes(entry, scopes, cloneScopesFn) {
  const targetOuter = entry.outerDepth !== undefined ? entry.outerDepth : entry.depth;
  const liveOuterLen = Math.min(targetOuter, scopes.length);
  const captured = entry.envScopes
    ? [...cloneScopesFn(scopes.slice(0, liveOuterLen)), ...cloneScopesFn(entry.envScopes)]
    : cloneScopesFn(scopes.slice(0, liveOuterLen));
  return { captured, effectDepth: liveOuterLen };
}

function isUndefinedExpr(expr) {
  if (!expr) return true;
  if (expr.type === 'ConditionalExpression') {
    return isUndefinedExpr(expr.consequent) || isUndefinedExpr(expr.alternate);
  }
  return (expr.type === 'Identifier' && expr.name === 'undefined')
    || (expr.type === 'UnaryExpression' && expr.operator === 'void');
}

const PURE_LITERAL_TYPES = new Set([
  'NumericLiteral', 'StringLiteral', 'BooleanLiteral', 'NullLiteral', 'BigIntLiteral', 'RegExpLiteral',
]);

function isPureLiteralExpr(node) {
  return Boolean(!node || PURE_LITERAL_TYPES.has(node.type) || isUndefinedExpr(node));
}

const DEFINITELY_DEFINED_TYPES = new Set([
  'ObjectExpression', 'ArrayExpression', 'FunctionExpression', 'ArrowFunctionExpression',
  'ClassExpression', 'StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'BigIntLiteral',
  'RegExpLiteral', 'TemplateLiteral', 'NewExpression', 'BinaryExpression', 'UpdateExpression',
]);

function lookupMaybeUndefined(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].maybeUndefined?.has(name)) return scopes[i].maybeUndefined.get(name);
  }
  return false;
}

function isLogicalMaybeUndefined(expr, lookupFn, isDefinedCallFn) {
  if (expr.operator === '&&') {
    return isMaybeUndefinedExpr(expr.left, lookupFn, isDefinedCallFn)
      || isMaybeUndefinedExpr(expr.right, lookupFn, isDefinedCallFn);
  }
  if (expr.operator === '||' || expr.operator === '??') {
    return isMaybeUndefinedExpr(expr.right, lookupFn, isDefinedCallFn);
  }
  return true;
}

function isMaybeUndefinedExpr(expr, lookupFn, isDefinedCallFn) {
  if (!expr || isUndefinedExpr(expr)) return true;
  if (isObjectIdentityCall(expr)) return isMaybeUndefinedExpr(expr.arguments[0], lookupFn, isDefinedCallFn);
  const refKey = identOrThisName(expr);
  if (refKey) return lookupFn(refKey);
  if (DEFINITELY_DEFINED_TYPES.has(expr.type)) return false;
  if (expr.type === 'UnaryExpression') return expr.operator === 'void';
  if (expr.type === 'AssignmentExpression' && expr.operator === '=') {
    return isMaybeUndefinedExpr(expr.right, lookupFn, isDefinedCallFn);
  }
  if (expr.type === 'SequenceExpression') {
    return isMaybeUndefinedExpr(expr.expressions?.[expr.expressions.length - 1], lookupFn, isDefinedCallFn);
  }
  if (expr.type === 'ConditionalExpression') {
    return isMaybeUndefinedExpr(expr.consequent, lookupFn, isDefinedCallFn)
      || isMaybeUndefinedExpr(expr.alternate, lookupFn, isDefinedCallFn);
  }
  if (expr.type === 'LogicalExpression') return isLogicalMaybeUndefined(expr, lookupFn, isDefinedCallFn);
  return !isDefinedCallFn(expr);
}

const NON_CALLABLE_NODE_TYPES = new Set([
  'NullLiteral', 'BooleanLiteral', 'NumericLiteral', 'StringLiteral', 'BigIntLiteral',
  'RegExpLiteral', 'TemplateLiteral', 'ObjectExpression', 'ArrayExpression',
  'UnaryExpression', 'BinaryExpression', 'UpdateExpression', 'NewExpression',
]);

function lookupMaybeNonCallable(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].maybeNonCallable?.has(name)) return scopes[i].maybeNonCallable.get(name);
  }
  return false;
}

function isAlwaysFalsyExpr(expr) {
  if (!expr || isUndefinedExpr(expr)) return true;
  if (expr.type === 'NullLiteral') return true;
  if (expr.type === 'BooleanLiteral') return !expr.value;
  if (expr.type === 'NumericLiteral') return expr.value === 0;
  if (expr.type === 'StringLiteral') return expr.value === '';
  return false;
}

function isLogicalMaybeNonCallable(expr, lookupFn, lookupUndefFn, extraCallablePred) {
  if (expr.operator === '&&') return true;
  if (expr.operator === '||' || expr.operator === '??') {
    const leftKey = identOrThisName(expr.left);
    const leftUndef = Boolean(leftKey && lookupUndefFn(leftKey));
    if (isAlwaysFalsyExpr(expr.left) || leftUndef) {
      return isMaybeNonCallableExpr(expr.right, lookupFn, lookupUndefFn, extraCallablePred);
    }
    return isMaybeNonCallableExpr(expr.left, lookupFn, lookupUndefFn, extraCallablePred)
      || isMaybeNonCallableExpr(expr.right, lookupFn, lookupUndefFn, extraCallablePred);
  }
  return true;
}

function isMaybeNonCallableExpr(expr, lookupFn, lookupUndefFn, extraCallablePred) {
  if (!expr || isUndefinedExpr(expr) || NON_CALLABLE_NODE_TYPES.has(expr.type)) return true;
  if (isObjectIdentityCall(expr)) return isMaybeNonCallableExpr(expr.arguments[0], lookupFn, lookupUndefFn, extraCallablePred);
  if (FUNC_NODE_TYPES.has(expr.type) || extraCallablePred(expr)) return false;
  if (isCallLike(expr) && isNamedProp(expr.callee, 'bind')) {
    return isMaybeNonCallableExpr(expr.callee.object, lookupFn, lookupUndefFn, extraCallablePred);
  }
  const refKey = identOrThisName(expr);
  if (refKey) return lookupFn(refKey);
  if (expr.type === 'AssignmentExpression' && expr.operator === '=') {
    return isMaybeNonCallableExpr(expr.right, lookupFn, lookupUndefFn, extraCallablePred);
  }
  if (expr.type === 'SequenceExpression') {
    return isMaybeNonCallableExpr(
      expr.expressions?.[expr.expressions.length - 1],
      lookupFn,
      lookupUndefFn,
      extraCallablePred,
    );
  }
  if (expr.type === 'ConditionalExpression') {
    return isMaybeNonCallableExpr(expr.consequent, lookupFn, lookupUndefFn, extraCallablePred)
      || isMaybeNonCallableExpr(expr.alternate, lookupFn, lookupUndefFn, extraCallablePred);
  }
  if (expr.type === 'LogicalExpression') {
    return isLogicalMaybeNonCallable(expr, lookupFn, lookupUndefFn, extraCallablePred);
  }
  return false;
}

function recordCallReturnOrigin(callReturnOrigins, callNode, res) {
  const hasIdx = Boolean(res?.returnIndexed?.length);
  if (!callNode || !res || (!res.returnsRawResp && !res.returnsRawContent && !hasIdx)) return;
  const prev = callReturnOrigins.get(callNode);
  const nextIdx = hasIdx
    ? (prev?.indexed ? mergeSnapListsByIndex(prev.indexed, res.returnIndexed) : res.returnIndexed.slice())
    : prev?.indexed;
  callReturnOrigins.set(callNode, {
    isRawResp: Boolean(prev?.isRawResp || res.returnsRawResp),
    isRawContent: Boolean(prev?.isRawContent || res.returnsRawContent),
    indexed: nextIdx,
  });
}

function runMultiTargetCall(entries, cloneFn, joinFn, getState, setState, runOne) {
  if (entries.length === 1) { runOne(entries[0]); return; }
  const pre = getState();
  let combined = null;
  for (const entry of entries) {
    setState(cloneFn(pre.scopes), pre.terminated);
    runOne(entry);
    const cur = getState();
    combined = combined ? combineBranches(combined, cur, joinFn) : cur;
  }
  setState(combined.scopes, combined.terminated);
}

function snapCacheTag(s) {
  const f = (s.fns || []).map(fnEntryTag).join('+');
  const g = s.getters?.length ? `;G[${s.getters.map(fnEntryTag).join('+')}]` : '';
  const sub = s.indexed?.length ? `[${s.indexed.map(snapCacheTag).join(';')}]` : '';
  const props = s.props?.size ? propMapCacheTag(s.props) : '';
  const refs = s.arrayRefs?.size ? `#${refSetTag(s.arrayRefs)}` : '';
  return `${s.isRawResp ? 'R' : ''}${s.isRawContent ? 'C' : ''}${s.isTailSummary ? 'T' : ''}${s.maybeUndefined ? 'U' : ''}${s.canInsertBefore ? 'O' : ''}${s.maybeNonCallable ? 'N' : ''}${s.kind || 0}:${f}${g}${sub}${props}${refs}`;
}

function mergeLogicalIdRefFields(owner, name, rightIndexed, rightRefs, rightObjRefs, rightProps) {
  if (rightIndexed) {
    owner.indexedOrigins.set(name, mergeSnapListsByIndex(owner.indexedOrigins.get(name) || [], rightIndexed));
  }
  if (rightRefs?.size) {
    owner.arrayRefs.set(name, unionRefSets(owner.arrayRefs.get(name), rightRefs));
  }
  if (rightObjRefs?.size) {
    owner.objRefs.set(name, joinBranchObjRefs(owner.objRefs.get(name), rightObjRefs));
  }
  if (rightProps?.size) {
    const merged = mergeSinglePropMaps(owner.propOrigins.get(name), rightProps);
    if (merged?.size) owner.propOrigins.set(name, merged);
  }
}

function collectNestedObjRefsFromPropMap(propMap, out = new Set(), depth = 0) {
  if (!propMap?.size || depth >= MAX_PROP_DEPTH) return out;
  for (const v of propMap.values()) {
    if (v?.objRefs?.size) for (const id of v.objRefs) out.add(id);
    if (v?.props?.size) collectNestedObjRefsFromPropMap(v.props, out, depth + 1);
  }
  return out;
}

function appendScopeRefParts(i, scope, parts, includeClean, includeObjRefs) {
  for (const [k, refs] of (scope.arrayRefs || []).entries()) {
    if (refs?.size) parts.push(`${i}:A:${k}=${refSetTag(refs)}`);
  }
  for (const [k, m] of (scope.propOrigins || []).entries()) {
    if (includeClean ? m?.size : propMapHasInteresting(m)) parts.push(`${i}:P:${k}=${propMapCacheTag(m)}`);
    if (includeObjRefs) {
      const nested = collectNestedObjRefsFromPropMap(m);
      if (nested.size) parts.push(`${i}:ON:${k}=${refSetTag(nested)}`);
    }
  }
  if (includeObjRefs) {
    for (const [k, refs] of (scope.objRefs || []).entries()) {
      if (refs?.size) parts.push(`${i}:O:${k}=${refSetTag(refs)}`);
    }
  }
}

function appendScopeFnAndIndexedParts(i, scope, parts, includeClean = false, includeObjRefs = false) {
  for (const [k, entries] of scope.localFns.entries()) {
    if (entries?.length) parts.push(`${i}:F:${k}=${entries.map(fnEntryTag).join('+')}`);
  }
  for (const [k, list] of scope.indexedOrigins.entries()) {
    if (list?.length) parts.push(`${i}:I:${k}=${list.map(snapCacheTag).join(';')}`);
  }
  appendScopeRefParts(i, scope, parts, includeClean, includeObjRefs);
}

function capturedRawSignature(capturedScopes, includeClean = false, includeObjRefs = false) {
  const parts = [];
  for (let i = 0; i < capturedScopes.length; i += 1) {
    for (const [k, v] of capturedScopes[i].rawResponses.entries()) if (v) parts.push(`${i}:R:${k}`);
    for (const [k, v] of capturedScopes[i].rawContentArrays.entries()) if (v) parts.push(`${i}:C:${k}`);
    for (const [k, v] of (capturedScopes[i].maybeUndefined || []).entries()) if (v) parts.push(`${i}:U:${k}`);
    for (const [k, v] of (capturedScopes[i].maybeNonCallable || []).entries()) if (v) parts.push(`${i}:N:${k}`);
    for (const [k, v] of (capturedScopes[i].safeHelpers || []).entries()) if (v) parts.push(`${i}:S${v}:${k}`);
    appendScopeFnAndIndexedParts(i, capturedScopes[i], parts, includeClean, includeObjRefs);
  }
  return parts.sort().join(',');
}

function lookupScopeFlag(scopes, kind, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i][kind].has(name)) return scopes[i][kind].get(name);
  }
  return false;
}

function collectParamSlots(patterns, snaps, out = []) {
  (patterns || []).forEach((param, idx) => {
    if (!param) return;
    if (param.type === 'RestElement') {
      const tail = sliceIndexedRest(snaps, idx);
      if (param.argument?.type === 'ArrayPattern') collectParamSlots(param.argument.elements, tail, out);
      else if (param.argument?.type === 'Identifier') out.push({ restName: param.argument.name, snaps: tail });
      return;
    }
    const snap = getIndexedSnapAt(snaps, idx);
    out.push({ param, snap, hasSnap: Boolean(snap) });
  });
  return out;
}

function recordExplicitIndexedParam(target, snap, idx, explicitIndexed) {
  if (!snap.indexed?.length) return;
  if (target?.type === 'Identifier') explicitIndexed.set(idx, { kind: 'id', name: target.name, list: snap.indexed });
  else if (target?.type === 'ArrayPattern') explicitIndexed.set(idx, { kind: 'arr', pattern: target, list: snap.indexed });
}

function isArgMaybeUndefined(snap, hasSnap) {
  return !hasSnap || Boolean(snap.maybeUndefined) || Boolean(snap.expr && isUndefinedExpr(snap.expr));
}

const FN_CLEAN_PROP_FLAGS_CACHE = new WeakMap();

function calleeMayCreateRawOrCron(callee) {
  if (!callee) return false;
  if (callee.type === 'Identifier') return callee.name === 'createIbMessage' || callee.name === 'require';
  return isNamedProp(callee, 'create')
    || isNamedProp(callee, 'stream')
    || isNamedProp(callee, 'createIbMessage')
    || isNamedProp(callee, 'finalMessage')
    || isNamedProp(callee, 'withResponse')
    || isNamedProp(callee, 'schedule')
    || isNamedProp(callee, 'require');
}

function updateScanFnFlags(node, state) {
  if (node.type === 'ThisExpression') { state.hasThis = true; return; }
  if (node.type === 'Identifier' && node.name === 'arguments') { state.hasArguments = true; return; }
  if (node.type === 'ObjectExpression' && (node.properties || []).some((p) => p?.type === 'SpreadElement')) {
    state.hasMerge = true;
    return;
  }
  if (node.type === 'AssignmentExpression' && isMemberLike(node.left)) { state.hasPropWrite = true; return; }
  if (!isCallLike(node)) return;
  if (isObjectAssignCallee(node.callee)) { state.hasMerge = true; state.hasPropWrite = true; }
  if (isStripThinkingBlocksCallee(node.callee)) state.hasPropWrite = true;
  if (calleeMayCreateRawOrCron(node.callee)) state.hasRawOrCron = true;
}

function scanFnCleanPropFlags(node, state) {
  if (!node || typeof node !== 'object' || !node.type) return;
  updateScanFnFlags(node, state);
  for (const key of Object.keys(node)) {
    if (SKIP_AST_KEYS.has(key)) continue;
    const val = node[key];
    if (!val || typeof val !== 'object') continue;
    if (Array.isArray(val)) val.forEach((child) => scanFnCleanPropFlags(child, state));
    else if (val.type) scanFnCleanPropFlags(val, state);
  }
}

function getFnCleanPropFlags(fnNode) {
  if (!fnNode) return { hasMerge: false, hasPropWrite: false, hasRawOrCron: false, hasThis: false, hasArguments: false };
  const cached = FN_CLEAN_PROP_FLAGS_CACHE.get(fnNode);
  if (cached) return cached;
  const state = { hasMerge: false, hasPropWrite: false, hasRawOrCron: false, hasThis: false, hasArguments: false };
  if (fnNode.params) fnNode.params.forEach((p) => scanFnCleanPropFlags(p, state));
  if (fnNode.body) scanFnCleanPropFlags(fnNode.body, state);
  FN_CLEAN_PROP_FLAGS_CACHE.set(fnNode, state);
  return state;
}

function patternHasDefault(pattern) {
  if (!pattern || pattern.type === 'Identifier') return false;
  if (pattern.type === 'AssignmentPattern') return true;
  if (pattern.type === 'RestElement') return patternHasDefault(pattern.argument);
  if (pattern.type === 'ArrayPattern') return (pattern.elements || []).some(patternHasDefault);
  if (pattern.type === 'ObjectPattern') {
    return (pattern.properties || []).some((p) => p?.type === 'ObjectProperty' && patternHasDefault(p.value));
  }
  return false;
}

function patternHasNonLiteralDefault(pattern) {
  if (!pattern || pattern.type === 'Identifier') return false;
  if (pattern.type === 'AssignmentPattern') return !isPureLiteralExpr(pattern.right) || patternHasNonLiteralDefault(pattern.left);
  if (pattern.type === 'RestElement') return patternHasNonLiteralDefault(pattern.argument);
  if (pattern.type === 'ArrayPattern') return (pattern.elements || []).some(patternHasNonLiteralDefault);
  if (pattern.type === 'ObjectPattern') {
    return (pattern.properties || []).some((p) => p?.type === 'ObjectProperty' && patternHasNonLiteralDefault(p.value));
  }
  return false;
}

function collectObjectPatternDefaultKeys(pattern, out = new Set()) {
  if (!pattern || pattern.type !== 'ObjectPattern') return out.size ? out : null;
  for (const prop of pattern.properties || []) {
    if (prop?.type !== 'ObjectProperty' || !patternHasDefault(prop.value)) continue;
    const key = propKeyName(prop);
    if (key) out.add(key);
  }
  return out.size ? out : null;
}

function filterPropMap(propMap, allowedCleanKeys = null) {
  if (!propMap?.size) return null;
  const out = new Map();
  for (const [k, v] of propMap.entries()) {
    if (isInterestingPropSnap(v) || (v?.isCleanProp && allowedCleanKeys?.has(k))) out.set(k, v);
  }
  return out.size ? out : null;
}

function collectIdSlotProps(slots, collectClean, collectObjRefs) {
  const fullProps = (collectClean || collectObjRefs) ? new Map() : null;
  const objRefs = collectObjRefs ? new Map() : null;
  slots.forEach((slot, idx) => {
    if (slot.restName || !slot.hasSnap) return;
    const target = slot.param.type === 'AssignmentPattern' ? slot.param.left : slot.param;
    if (target?.type !== 'Identifier') return;
    if (fullProps && slot.snap.props?.size) fullProps.set(idx, { name: target.name, props: slot.snap.props });
    if (objRefs) {
      const mergedRefs = unionRefSets(slot.snap.objRefs, collectNestedObjRefsFromPropMap(slot.snap.props));
      if (mergedRefs?.size) objRefs.set(idx, { name: target.name, refs: mergedRefs });
    }
  });
  return { fullProps, objRefs };
}

function resolveHelperCleanProps(
  paramsState, fnNode, captured, baseCapSig, sigFn, thisSnap = null, hasArgs = false, hasFileStripAlias = false,
) {
  const { slots, explicitTaints, explicitFns, explicitIndexed, explicitProps, explicitObjProps } = paramsState;
  const fnFlags = getFnCleanPropFlags(fnNode);
  const hasInterestingInput = Boolean(
    baseCapSig || explicitTaints.size || explicitIndexed.size || explicitFns.size
    || explicitProps.size || mapValuesHaveInterestingProps(explicitObjProps) || fnFlags.hasRawOrCron
    || isInterestingPropSnap(thisSnap) || hasArgs,
  );
  const includeClean = Boolean(fnFlags.hasMerge && hasInterestingInput);
  const includeObjRefs = Boolean((fnFlags.hasPropWrite || hasFileStripAlias) && hasInterestingInput);
  if (!includeClean && !includeObjRefs) {
    return { explicitProps, explicitObjRefs: null, capSig: baseCapSig, includeClean: false, includeObjRefs: false };
  }
  const { fullProps, objRefs } = collectIdSlotProps(slots, includeClean, includeObjRefs);
  return {
    explicitProps: fullProps || explicitProps,
    explicitObjRefs: objRefs,
    capSig: sigFn(captured, includeClean, includeObjRefs),
    includeClean,
    includeObjRefs,
  };
}

function recordExplicitParamExtras(target, snap, idx, { explicitFns, explicitIndexed, explicitRefs, explicitProps, explicitObjProps }) {
  if (target?.type === 'Identifier' && snap.fns.length) explicitFns.set(idx, { name: target.name, fns: snap.fns });
  if (target?.type === 'Identifier' && snap.arrayRefs?.size) explicitRefs.set(idx, { name: target.name, refs: snap.arrayRefs });
  if (target?.type === 'Identifier' && propMapHasInteresting(snap.props)) explicitProps.set(idx, { name: target.name, props: snap.props });
  if (target?.type === 'ObjectPattern' && snap.props?.size) {
    const filtered = filterPropMap(snap.props, collectObjectPatternDefaultKeys(target));
    if (filtered) explicitObjProps.set(idx, { pattern: target, props: filtered });
  }
  recordExplicitIndexedParam(target, snap, idx, explicitIndexed);
}

function collectCallParamsState(params, argSnaps, resolveTaint) {
  const slots = collectParamSlots(params, argSnaps);
  const explicitTaints = new Map();
  const explicitFns = new Map();
  const explicitIndexed = new Map();
  const explicitRefs = new Map();
  const explicitProps = new Map();
  const explicitObjProps = new Map();
  const explicitUndefs = new Map();
  const explicitNonCallables = new Map();
  const restSnaps = new Map();
  const defaultIdxs = [];
  const hasNestedDefaults = (params || []).some(patternHasNonLiteralDefault);
  slots.forEach((slot, idx) => {
    if (slot.restName) { restSnaps.set(slot.restName, slot.snaps); return; }
    const { param, snap, hasSnap } = slot;
    const target = param.type === 'AssignmentPattern' ? param.left : param;
    const mayBeUndef = isArgMaybeUndefined(snap, hasSnap);
    if (param.type === 'AssignmentPattern' && mayBeUndef) defaultIdxs.push(idx);
    else if (mayBeUndef && target?.type === 'Identifier') explicitUndefs.set(idx, target.name);
    if (!hasSnap) return;
    if (snap.maybeNonCallable && target?.type === 'Identifier') explicitNonCallables.set(idx, target.name);
    const taint = resolveTaint(target, snap, idx);
    if (taint) explicitTaints.set(idx, taint);
    recordExplicitParamExtras(target, snap, idx, { explicitFns, explicitIndexed, explicitRefs, explicitProps, explicitObjProps });
  });
  return {
    slots, explicitTaints, explicitFns, explicitIndexed, explicitRefs, explicitProps, explicitObjProps,
    explicitUndefs, explicitNonCallables, restSnaps, defaultIdxs, hasNestedDefaults,
  };
}

function mapValuesHaveInterestingProps(propEntries) {
  if (!propEntries?.size) return false;
  for (const entry of propEntries.values()) {
    if (propMapHasInteresting(entry?.props)) return true;
  }
  return false;
}

function hasCallParamsSignal({
  explicitTaints, explicitFns, explicitIndexed, explicitRefs, explicitProps, explicitObjProps,
  explicitUndefs, explicitNonCallables, restSnaps, defaultIdxs, hasNestedDefaults,
}) {
  return Boolean(
    explicitTaints.size || explicitFns.size || explicitIndexed.size || explicitRefs?.size
    || mapValuesHaveInterestingProps(explicitProps) || mapValuesHaveInterestingProps(explicitObjProps)
    || explicitUndefs.size || explicitNonCallables.size || restSnaps.size || defaultIdxs.length || hasNestedDefaults,
  );
}

function prepareHelperThisState(thisSnap, includeClean, includeObjRefs) {
  if (!thisSnap) return { thisSnap: null, thisProps: null, thisObjRefs: null, thisSig: '' };
  const thisProps = (includeClean || includeObjRefs)
    ? cloneSinglePropMap(thisSnap.props)
    : filterPropMap(thisSnap.props);
  const thisObjRefs = includeObjRefs
    ? unionRefSets(thisSnap.objRefs, collectNestedObjRefsFromPropMap(thisSnap.props))
    : null;
  const filteredSnap = toCleanIndexedSnap({ ...thisSnap, props: thisProps, objRefs: null });
  const refPart = thisObjRefs?.size ? `:${refSetTag(thisObjRefs)}` : '';
  const thisSig = (isInterestingPropSnap(filteredSnap) || refPart)
    ? `${snapCacheTag(filteredSnap)}${refPart}`
    : '';
  return { thisSnap: filteredSnap, thisProps, thisObjRefs, thisSig };
}

function prepareHelperArgumentsState(fnNode, argSnaps) {
  if (fnNode.type === 'ArrowFunctionExpression' || !getFnCleanPropFlags(fnNode).hasArguments) {
    return { argsList: null, argsSig: '' };
  }
  const cleanList = boundIndexedOrigins((argSnaps || []).map((s) => toCleanIndexedSnap(s)));
  if (!cleanList.length || !hasInterestingSnap(cleanList)) return { argsList: null, argsSig: '' };
  return { argsList: cleanList, argsSig: cleanList.map(snapCacheTag).join(';') };
}

function buildCallCacheSig(
  explicitTaints,
  explicitFns,
  defaultIdxs,
  capSig,
  restSnaps = null,
  explicitIndexed = null,
  explicitUndefs = null,
  explicitNonCallables = null,
  explicitRefs = null,
  explicitProps = null,
  explicitObjProps = null,
  explicitObjRefs = null,
  thisSig = '',
  argsSig = '',
) {
  const taintSig = [...explicitTaints.values()].map((t) => `${t.idx}:${t.kind}`).join(',');
  const fnsSig = [...explicitFns.entries()].map(([i, f]) => `${i}:${f.fns.map(fnEntryTag).join('+')}`).join(',');
  const idxSig = explicitIndexed
    ? [...explicitIndexed.entries()].map(([i, v]) => `${i}=${v.list.map(snapCacheTag).join(';')}`).join(',')
    : '';
  const refSig = explicitRefs ? [...explicitRefs.entries()].map(([i, v]) => `${i}=${refSetTag(v.refs)}`).join(',') : '';
  const objRefSig = explicitObjRefs ? [...explicitObjRefs.entries()].map(([i, v]) => `${i}=${refSetTag(v.refs)}`).join(',') : '';
  const propSig = explicitProps ? [...explicitProps.entries()].map(([i, v]) => `${i}=${propMapCacheTag(v.props)}`).join(',') : '';
  const objPropSig = explicitObjProps ? [...explicitObjProps.entries()].map(([i, v]) => `${i}=${propMapCacheTag(v.props)}`).join(',') : '';
  const restSig = restSnaps ? [...restSnaps.entries()].map(([n, l]) => `${n}=${l.map(snapCacheTag).join(';')}`).join(',') : '';
  const undefSig = explicitUndefs ? [...explicitUndefs.keys()].join(',') : '';
  const nonCallSig = explicitNonCallables ? [...explicitNonCallables.keys()].join(',') : '';
  const argsPart = argsSig ? `|A:${argsSig}` : '';
  return `${taintSig}|${fnsSig}|${idxSig}|${refSig}|or=${objRefSig}|p=${propSig}|op=${objPropSig}|t=${thisSig}${argsPart}|${restSig}|${capSig}|defs=${defaultIdxs.join(',')}|u=${undefSig}|nc=${nonCallSig}`;
}

function markAwaitedCalls(expr, awaitedCalls) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur) return;
  if (isCallLike(cur)) { awaitedCalls.add(cur); return; }
  if (cur.type === 'SequenceExpression') { markAwaitedCalls(cur.expressions?.[cur.expressions.length - 1], awaitedCalls); return; }
  if (cur.type === 'ConditionalExpression') {
    markAwaitedCalls(cur.consequent, awaitedCalls);
    markAwaitedCalls(cur.alternate, awaitedCalls);
    return;
  }
  if (cur.type === 'LogicalExpression') {
    markAwaitedCalls(cur.left, awaitedCalls);
    markAwaitedCalls(cur.right, awaitedCalls);
  }
}

function matchesBranchExpr(expr, predicate) {
  if (expr.type === 'AssignmentExpression' && expr.operator === '=') return predicate(expr.right);
  if (expr.type === 'SequenceExpression') return predicate(expr.expressions?.[expr.expressions.length - 1]);
  if (expr.type === 'ConditionalExpression') {
    return predicate(expr.consequent) || predicate(expr.alternate);
  }
  if (expr.type === 'LogicalExpression') {
    if (expr.operator === '&&') return predicate(expr.right);
    if (expr.operator === '||' || expr.operator === '??') {
      return predicate(expr.left) || predicate(expr.right);
    }
  }
  return null;
}

function callOriginFlag(callReturnOrigins, expr, key) {
  return Boolean(callReturnOrigins && isCallLike(expr) && callReturnOrigins.get(expr)?.[key]);
}

function spreadHasContentProp(arg, scopes, hasAnthropicSignal, callReturnOrigins, hasRaw) {
  if (isRawResponseExpr(arg, scopes, hasAnthropicSignal, callReturnOrigins)) return true;
  const contentProp = resolveObjectPropMap(scopes, arg, callReturnOrigins)?.get('content');
  if (contentProp?.isRawContent) return true;
  if (contentProp?.isCleanProp) return false;
  return hasRaw;
}

function objectExprHasRawContent(objExpr, scopes, hasAnthropicSignal, callReturnOrigins, initial = false) {
  let hasRaw = initial;
  for (const prop of objExpr.properties || []) {
    if (prop.type === 'SpreadElement') {
      hasRaw = spreadHasContentProp(prop.argument, scopes, hasAnthropicSignal, callReturnOrigins, hasRaw);
    } else if (prop.type === 'ObjectProperty' && propKeyName(prop) === 'content') {
      hasRaw = isRawContentExpr(prop.value, scopes, hasAnthropicSignal, callReturnOrigins);
    } else if (prop.type === 'ObjectMethod' && propKeyName(prop) === 'content') {
      hasRaw = prop.kind === 'get'
        ? Boolean(callReturnOrigins?.objPropSnaps?.get(objExpr)?.get('content')?.isRawContent)
        : false;
    }
  }
  return hasRaw;
}

function isObjectAssignCallee(callee) {
  return Boolean(
    isNamedProp(callee, 'assign')
    && callee.object?.type === 'Identifier'
    && callee.object.name === 'Object',
  );
}

function isObjectAssignRaw(expr, scopes, hasAnthropicSignal, callReturnOrigins) {
  if (!isCallLike(expr) || !isObjectAssignCallee(expr.callee)) return false;
  let hasRaw = false;
  for (const rawArg of expr.arguments || []) {
    const arg = unwrapPromisePassthrough(rawArg);
    if (arg?.type === 'ObjectExpression') {
      hasRaw = objectExprHasRawContent(arg, scopes, hasAnthropicSignal, callReturnOrigins, hasRaw);
    } else {
      hasRaw = spreadHasContentProp(arg, scopes, hasAnthropicSignal, callReturnOrigins, hasRaw);
    }
  }
  return hasRaw;
}

function appendSpreadOrElems(out, items) {
  if (!items.length) return;
  if (!out.some((s) => Boolean(s?.isTailSummary || s?.canInsertBefore))) {
    out.push(...items);
    return;
  }
  const merged = appendSegmentSnaps(out, items);
  out.length = 0;
  out.push(...merged);
}

function pushSpreadArgElement(arg, walkFn, makeSnap, lookupList, out, callIndexedSource, scopes) {
  if (arg.argument?.type === 'ArrayExpression') {
    for (const el of arg.argument.elements || []) {
      pushArgElement(el, walkFn, makeSnap, lookupList, out, callIndexedSource, scopes);
    }
    return;
  }
  walkFn(arg.argument);
  const spreadExpr = unwrapPromiseStep(arg.argument);
  const list = scopes
    ? resolveIndexedObjectList(scopes, spreadExpr, callIndexedSource)
    : (spreadExpr?.type === 'Identifier' ? lookupList(spreadExpr.name) : lookupCallIndexed(callIndexedSource, spreadExpr));
  if (list?.length) {
    appendSpreadOrElems(out, list.map((item) => ({ ...item, expr: arg })));
  } else if (!isKnownEmptyArrayValue(spreadExpr, scopes, callIndexedSource)) {
    appendSpreadOrElems(out, [{ expr: arg, fns: [], isTailSummary: true, canInsertBefore: true }]);
  }
}

function pushArgElement(arg, walkFn, makeSnap, lookupList, out, callIndexedSource = null, scopes = null) {
  if (!arg) { appendSpreadOrElems(out, [{ expr: null, fns: [], maybeUndefined: true }]); return; }
  if (arg.type !== 'SpreadElement') {
    walkFn(arg);
    appendSpreadOrElems(out, [makeSnap(arg)]);
    return;
  }
  pushSpreadArgElement(arg, walkFn, makeSnap, lookupList, out, callIndexedSource, scopes);
}

function walkAndCollectArgSnaps(args, walkFn, makeSnap, lookupList, callIndexedSource = null, scopes = null) {
  const out = [];
  for (const arg of args || []) {
    pushArgElement(arg, walkFn, makeSnap, lookupList, out, callIndexedSource, scopes);
  }
  return out.some((s) => s?.isTailSummary) ? boundIndexedOrigins(out) : out;
}

const MAX_INDEXED_ORIGINS = 8;
const MAX_INDEXED_DEPTH = 4;

function cloneNestedIndexed(list, depth = 0) {
  if (!list?.length || depth >= MAX_INDEXED_DEPTH) return null;
  return boundIndexedOrigins(list.map((s) => toCleanIndexedSnap(s, false, depth + 1)), depth + 1);
}

function mergeOptionalIndexed(a, b, depth = 0) {
  if (depth >= MAX_INDEXED_DEPTH) return null;
  if (a?.length && b?.length) return mergeSnapListsByIndex(a, b, depth + 1);
  const only = a?.length ? a : (b?.length ? b : null);
  return only ? cloneNestedIndexed(only, depth) : null;
}

function mergeNestedIndexedList(snaps, depth = 0) {
  if (depth >= MAX_INDEXED_DEPTH) return null;
  let merged = null;
  for (const s of snaps) {
    if (!s?.indexed?.length) continue;
    merged = merged ? mergeSnapListsByIndex(merged, s.indexed, depth + 1) : cloneNestedIndexed(s.indexed, depth);
  }
  return merged;
}

function mergeTwoSnaps(ai, bi, depth = 0) {
  return {
    isRawResp: Boolean(ai.isRawResp || bi.isRawResp),
    isRawContent: Boolean(ai.isRawContent || bi.isRawContent),
    isTailSummary: Boolean(ai.isTailSummary || bi.isTailSummary),
    maybeUndefined: Boolean(ai.maybeUndefined || bi.maybeUndefined),
    canInsertBefore: Boolean(ai.canInsertBefore || bi.canInsertBefore),
    maybeNonCallable: Boolean(ai.maybeNonCallable || bi.maybeNonCallable),
    kind: (ai.kind || 0) | (bi.kind || 0),
    fns: mergeUniqueFnLists(ai.fns || [], bi.fns || []),
    getters: mergeUniqueFnLists(ai.getters || [], bi.getters || []),
    indexed: mergeOptionalIndexed(ai.indexed, bi.indexed, depth),
    props: mergeSinglePropMaps(ai.props, bi.props, depth),
    arrayRefs: unionRefSets(ai.arrayRefs, bi.arrayRefs),
    objRefs: joinBranchObjRefs(ai.objRefs, bi.objRefs),
  };
}

function mergeSnapListsByIndex(a, b, depth = 0) {
  const len = Math.max(a.length, b.length);
  const out = [];
  for (let i = 0; i < len; i += 1) {
    const ai = getIndexedSnapAt(a, i);
    const bi = getIndexedSnapAt(b, i);
    const merged = mergeTwoSnaps(ai || {}, bi || {}, depth);
    if (!ai || !bi) merged.canInsertBefore = true;
    out.push(merged);
  }
  return boundIndexedOrigins(out, depth);
}

function collectBranchArrayElementSnaps(expr, makeSnap, lookupList, recurse, callIndexedSource) {
  if (expr.type === 'AssignmentExpression' && expr.operator === '=') return recurse(expr.right, makeSnap, lookupList, callIndexedSource);
  if (expr.type === 'SequenceExpression') {
    const last = expr.expressions ? expr.expressions[expr.expressions.length - 1] : null;
    return recurse(last, makeSnap, lookupList, callIndexedSource);
  }
  if (expr.type === 'ConditionalExpression') {
    return mergeSnapListsByIndex(
      recurse(expr.consequent, makeSnap, lookupList, callIndexedSource),
      recurse(expr.alternate, makeSnap, lookupList, callIndexedSource),
    );
  }
  if (expr.type === 'LogicalExpression') {
    if (expr.operator === '&&') return recurse(expr.right, makeSnap, lookupList, callIndexedSource);
    if (expr.operator === '||' || expr.operator === '??') {
      return mergeSnapListsByIndex(
        recurse(expr.left, makeSnap, lookupList, callIndexedSource),
        recurse(expr.right, makeSnap, lookupList, callIndexedSource),
      );
    }
  }
  return [];
}

function resolveIndexedElements(cur, makeSnap, lookupList, callIndexedSource, scopes = null) {
  const elemIdx = staticArrayIndex(cur);
  const isDyn = elemIdx < 0 && isDynamicComputedIndex(cur);
  if (elemIdx < 0 && !isDyn) return null;
  const parentList = collectArrayElementSnaps(cur.object, makeSnap, lookupList, callIndexedSource, scopes);
  if (elemIdx >= 0) {
    const elemSnap = getIndexedSnapAt(parentList, elemIdx);
    return elemSnap?.indexed ? elemSnap.indexed.slice() : [];
  }
  return mergeNestedIndexedList(parentList) || [];
}

function staticSignedInt(expr) {
  if (!expr) return null;
  if (expr.type === 'NumericLiteral' && Number.isInteger(expr.value)) return expr.value;
  if (expr.type === 'UnaryExpression' && expr.argument?.type === 'NumericLiteral' && Number.isInteger(expr.argument.value)) {
    if (expr.operator === '-') return -expr.argument.value;
    if (expr.operator === '+') return expr.argument.value;
  }
  return null;
}

function isArrayStaticCall(callee, methodName) {
  return Boolean(isNamedProp(callee, methodName) && callee.object?.type === 'Identifier' && callee.object.name === 'Array');
}

const ARRAY_NEW_COPY_METHODS = new Set([
  'slice', 'concat', 'toReversed', 'toSorted', 'toSpliced', 'with',
]);

function isArrayCopyCall(expr) {
  if (!isCallLike(expr)) return false;
  return isNamedProp(expr.callee, 'slice')
    || isNamedProp(expr.callee, 'concat')
    || isNamedProp(expr.callee, 'toReversed')
    || isNamedProp(expr.callee, 'toSorted')
    || isNamedProp(expr.callee, 'toSpliced')
    || isNamedProp(expr.callee, 'with')
    || isNamedProp(expr.callee, 'splice')
    || isArrayStaticCall(expr.callee, 'from')
    || isArrayStaticCall(expr.callee, 'of');
}

function hasUnknownElemLength(list) {
  return Boolean(list?.some((s) => s?.isTailSummary || s?.canInsertBefore));
}

function computeReversedList(list) {
  if (!list?.length) return [];
  if (hasUnknownElemLength(list)) {
    return [{ ...toCleanIndexedSnap(mergeIterableElementSnaps(list)), isTailSummary: true }];
  }
  return list.slice().reverse().map((s) => toCleanIndexedSnap(s));
}

function computeSortedList(list) {
  if (!list?.length) return [];
  const merged = toCleanIndexedSnap(mergeIterableElementSnaps(list));
  if (hasUnknownElemLength(list)) return [{ ...merged, isTailSummary: true }];
  return Array.from({ length: list.length }, () => merged);
}

function computeUnshiftedList(list, argSnaps) {
  const cur = (list || []).map(preserveIndexedSnap);
  if (!argSnaps?.length) return cur;
  const cleanArgs = argSnaps.map((s) => toCleanIndexedSnap(s));
  return appendSegmentSnaps(cleanArgs, cur);
}

function clampSpliceStart(startVal, len) {
  return startVal < 0 ? Math.max(len + startVal, 0) : Math.min(startVal, len);
}

function computeSpliceOutcome(list, rawArgSnaps, callArgs) {
  const elems = list || [];
  if (!rawArgSnaps.length) {
    return { removed: [], remaining: elems.map(preserveIndexedSnap) };
  }
  const insertSnaps = rawArgSnaps.slice(2).map((s) => toCleanIndexedSnap(s));
  const hasSpread = (callArgs || []).some((a) => a?.type === 'SpreadElement');
  const startVal = parseSliceBound(rawArgSnaps[0], 0);
  const delVal = (callArgs || []).length < 2 ? elems.length : parseSliceBound(rawArgSnaps[1], 0);
  if (!hasSpread && !hasUnknownElemLength(elems) && startVal !== null && delVal !== null) {
    const start = clampSpliceStart(startVal, elems.length);
    const delCount = Math.max(0, Math.min(delVal, elems.length - start));
    return {
      removed: elems.slice(start, start + delCount).map((s) => toCleanIndexedSnap(s)),
      remaining: boundIndexedOrigins([...elems.slice(0, start), ...insertSnaps, ...elems.slice(start + delCount)]),
    };
  }
  const merged = elems.length ? toCleanIndexedSnap(mergeIterableElementSnaps(elems)) : null;
  const all = merged ? [merged, ...insertSnaps] : insertSnaps;
  return {
    removed: merged ? [{ ...merged, isTailSummary: true }] : [],
    remaining: all.length ? [{ ...toCleanIndexedSnap(mergeIterableElementSnaps(all)), isTailSummary: true }] : [],
  };
}

function computeFilledList(list, rawArgSnaps, callArgs) {
  if (!list?.length) return (list || []).slice();
  const fillSnap = rawArgSnaps.length ? toCleanIndexedSnap(rawArgSnaps[0]) : { fns: [], maybeUndefined: true };
  const hasSpread = (callArgs || []).some((a) => a?.type === 'SpreadElement');
  const startVal = parseSliceBound(rawArgSnaps[1], 0);
  const endVal = parseSliceBound(rawArgSnaps[2], list.length);
  if (!hasSpread && !hasUnknownElemLength(list) && startVal !== null && endVal !== null) {
    const s = clampSpliceStart(startVal, list.length);
    const e = clampSpliceStart(endVal, list.length);
    return list.map((slot, i) => (i >= s && i < e ? fillSnap : toCleanIndexedSnap(slot)));
  }
  if (hasUnknownElemLength(list)) {
    return [{ ...toCleanIndexedSnap(mergeIterableElementSnaps([...list, fillSnap])), isTailSummary: true }];
  }
  return list.map((slot) => mergeTwoSnaps(slot || {}, fillSnap));
}

function computeWithList(list, rawArgSnaps, callArgs) {
  if (!list?.length || rawArgSnaps.length < 2) return (list || []).slice();
  const valSnap = toCleanIndexedSnap(rawArgSnaps[1]);
  const hasSpread = (callArgs || []).some((a) => a?.type === 'SpreadElement');
  const idxVal = hasSpread ? null : parseStaticAtIndex(rawArgSnaps[0]?.expr);
  if (!hasUnknownElemLength(list) && idxVal !== null) {
    const normIdx = idxVal < 0 ? list.length + idxVal : idxVal;
    if (normIdx >= 0 && normIdx < list.length) {
      return list.map((s, i) => (i === normIdx ? valSnap : toCleanIndexedSnap(s)));
    }
  }
  return list.map((slot) => mergeTwoSnaps(slot || {}, valSnap));
}

function computeArrayTransformNext(method, list, rawArgSnaps, callArgs) {
  if (method === 'reverse') return computeReversedList(list);
  if (method === 'sort') return computeSortedList(list);
  if (method === 'unshift') return computeUnshiftedList(list, rawArgSnaps);
  if (method === 'fill') return computeFilledList(list, rawArgSnaps, callArgs);
  return computeSpliceOutcome(list, rawArgSnaps, callArgs).remaining;
}

function computeArrayCopyOut(callee, copyElems, rawArgSnaps, callArgs, scopes) {
  if (isNamedProp(callee, 'slice')) return computeSliceSnaps(copyElems, rawArgSnaps, callArgs);
  if (isNamedProp(callee, 'concat')) return computeConcatSnaps(copyElems, rawArgSnaps, callee.object, scopes);
  if (isNamedProp(callee, 'toReversed')) return computeReversedList(copyElems);
  if (isNamedProp(callee, 'toSorted')) return computeSortedList(copyElems);
  if (isNamedProp(callee, 'toSpliced')) return computeSpliceOutcome(copyElems, rawArgSnaps, callArgs).remaining;
  if (isNamedProp(callee, 'with')) return computeWithList(copyElems, rawArgSnaps, callArgs);
  if (isArrayStaticCall(callee, 'of')) return boundIndexedOrigins(rawArgSnaps.map((s) => toCleanIndexedSnap(s)));
  return null;
}

function parseSliceBound(snap, fallback) {
  if (!snap || isUndefinedExpr(snap.expr)) return fallback;
  return staticSignedInt(snap.expr);
}

function computeSliceSnaps(elemSnaps, rawArgSnaps, callArgs) {
  if (!elemSnaps.length) return [];
  if (!rawArgSnaps.length && !(callArgs || []).length) return elemSnaps.map((s) => toCleanIndexedSnap(s));
  const hasSpread = (callArgs || []).some((a) => a?.type === 'SpreadElement');
  const startVal = parseSliceBound(rawArgSnaps[0], 0);
  const endVal = parseSliceBound(rawArgSnaps[1], undefined);
  const canCompute = !hasSpread && startVal !== null && endVal !== null;
  const hasExactLen = !elemSnaps.some((s) => Boolean(s?.isTailSummary || s?.canInsertBefore));
  if (canCompute && hasExactLen) {
    return boundIndexedOrigins(elemSnaps.slice(startVal, endVal).map((s) => toCleanIndexedSnap(s)));
  }
  if (canCompute && startVal >= 0 && endVal === undefined && !elemSnaps.some((s) => Boolean(s?.canInsertBefore))) {
    return sliceIndexedRest(elemSnaps, startVal);
  }
  return [{ ...toCleanIndexedSnap(mergeIterableElementSnaps(elemSnaps)), isTailSummary: true }];
}

function isNonElementEmptyArraySnap(argSnap) {
  return Boolean(
    isKnownEmptyArrayExpr(argSnap?.expr)
    || (argSnap?.arrayRefs?.size && !argSnap.isRawResp && !argSnap.isRawContent && !argSnap.kind && !argSnap.fns?.length),
  );
}

function preserveIndexedSnap(s) {
  return { ...toCleanIndexedSnap(s), canInsertBefore: Boolean(s?.canInsertBefore) };
}

function appendSegmentSnaps(prev, segment) {
  if (!segment.length) return prev;
  if (!prev.length) return boundIndexedOrigins(segment);
  const tailIdx = prev.findIndex((s) => s?.isTailSummary);
  if (tailIdx < 0 && !prev.some((s) => Boolean(s?.canInsertBefore))) {
    return boundIndexedOrigins([...prev, ...segment]);
  }
  const candidates = buildPushCandidates(prev, segment, tailIdx);
  let merged = boundIndexedOrigins(candidates[0]);
  for (let i = 1; i < candidates.length; i += 1) {
    merged = mergeSnapListsByIndex(merged, boundIndexedOrigins(candidates[i]));
  }
  return merged;
}

function isKnownEmptyArrayValue(expr, scopes, callIndexedSource = null) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur) return false;
  if (isKnownEmptyArrayExpr(cur)) return true;
  if (!scopes) return false;
  const refKey = identOrThisName(cur);
  if (refKey && lookupArrayRefs(scopes, refKey)?.size) {
    return !(lookupIndexedList(scopes, refKey)?.length);
  }
  if (isMemberLike(cur)) {
    const origin = lookupPropOrigin(scopes, cur, callIndexedSource) || lookupIndexedOrigin(scopes, cur, callIndexedSource);
    return Boolean(origin?.arrayRefs?.size && !origin.indexed?.length);
  }
  return false;
}

function isKnownEmptyArrayLikeExpr(expr) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur) return true;
  if (isKnownEmptyArrayExpr(cur)) return true;
  if (cur.type === 'StringLiteral') return cur.value.length === 0;
  if (cur.type === 'ObjectExpression') {
    const lenProp = (cur.properties || []).find((p) => p.type === 'ObjectProperty' && propKeyName(p) === 'length');
    const lenVal = lenProp ? staticSignedInt(lenProp.value) : null;
    if (lenVal !== null) return lenVal <= 0;
  }
  return false;
}

function buildArrayLikeElemsList(byIdx, overflowSnaps, maxKeyPlus1, staticLen) {
  if (!byIdx.size && !overflowSnaps.length) return [];
  if (overflowSnaps.length) {
    const prefixCount = MAX_INDEXED_ORIGINS - 1;
    const out = Array.from({ length: prefixCount }, (_, i) => byIdx.get(i) || { fns: [], maybeUndefined: true });
    out.push({ ...mergeIterableElementSnaps(overflowSnaps), isTailSummary: true, maybeUndefined: true });
    return out;
  }
  const count = staticLen !== null
    ? Math.min(MAX_INDEXED_ORIGINS, staticLen)
    : Math.min(MAX_INDEXED_ORIGINS, maxKeyPlus1);
  return Array.from({ length: count }, (_, i) => byIdx.get(i) || { fns: [], maybeUndefined: true });
}

function elemsFromArrayLikePropMap(propMap) {
  if (!propMap?.has('length')) return [];
  const lenSnap = propMap.get('length');
  const staticLen = lenSnap?.staticInt !== undefined ? lenSnap.staticInt : null;
  if (staticLen !== null && staticLen <= 0) return [];
  let maxKeyPlus1 = 0;
  const byIdx = new Map();
  const overflowSnaps = [];
  for (const [key, val] of propMap.entries()) {
    if (key === PROP_OVERFLOW_KEY) {
      if (staticLen === null || staticLen > MAX_INDEXED_ORIGINS - 1) overflowSnaps.push(val);
      continue;
    }
    if (!/^\d+$/.test(key)) continue;
    const idx = Number(key);
    if (staticLen !== null && idx >= staticLen) continue;
    if (idx >= MAX_INDEXED_ORIGINS - 1) { overflowSnaps.push(val); continue; }
    byIdx.set(idx, val);
    maxKeyPlus1 = Math.max(maxKeyPlus1, idx + 1);
  }
  return buildArrayLikeElemsList(byIdx, overflowSnaps, maxKeyPlus1, staticLen);
}

function extractInlineArrayLikeElems(cur, makeSnap) {
  let hasLength = false;
  let staticLen = null;
  const numericEntries = [];
  for (const prop of cur.properties || []) {
    if (prop.type !== 'ObjectProperty') continue;
    const key = propKeyName(prop);
    if (key === 'length') {
      hasLength = true;
      const lenVal = staticSignedInt(prop.value);
      if (lenVal !== null) staticLen = lenVal;
    } else if (/^\d+$/.test(key || '')) {
      numericEntries.push([Number(key), prop.value]);
    }
  }
  if (!hasLength || (staticLen !== null && staticLen <= 0)) return [];
  let maxKeyPlus1 = 0;
  const byIdx = new Map();
  const overflowSnaps = [];
  for (const [idx, valExpr] of numericEntries) {
    if (staticLen !== null && idx >= staticLen) continue;
    const snap = makeSnap(valExpr);
    if (idx >= MAX_INDEXED_ORIGINS - 1) { overflowSnaps.push(snap); continue; }
    byIdx.set(idx, snap);
    maxKeyPlus1 = Math.max(maxKeyPlus1, idx + 1);
  }
  return buildArrayLikeElemsList(byIdx, overflowSnaps, maxKeyPlus1, staticLen);
}

function collectPromiseSelectSnap(callNode, makeSnap, lookupList, callIndexedSource, scopes) {
  if (!isPromiseSelectCall(callNode) || !callNode.arguments?.[0]) return null;
  let elems = collectArrayElementSnaps(callNode.arguments[0], makeSnap, lookupList, callIndexedSource, scopes);
  if (!elems.length) {
    elems = extractArrayLikeObjectElems(callNode.arguments[0], makeSnap, scopes, callIndexedSource);
  }
  return elems.length ? mergeIterableElementSnaps(elems) : null;
}

function extractArrayLikeObjectElems(expr, makeSnap, scopes = null, callIndexedSource = null, directPropMap = null) {
  if (directPropMap?.size) return elemsFromArrayLikePropMap(directPropMap);
  const cur = unwrapPromisePassthrough(expr);
  if (!cur) return [];
  if (cur.type === 'ObjectExpression') {
    const cached = callIndexedSource?.objPropSnaps?.get(cur);
    if (cached?.size) return elemsFromArrayLikePropMap(cached);
    return extractInlineArrayLikeElems(cur, makeSnap);
  }
  const propMap = (scopes ? resolveObjectPropMap(scopes, cur, callIndexedSource) : null)
    || collectObjectPropSnaps(cur, makeSnap, scopes, callIndexedSource);
  return elemsFromArrayLikePropMap(propMap);
}

function computeConcatSnaps(elemSnaps, rawArgSnaps, recvExpr = null, scopes = null) {
  let out = elemSnaps.map(preserveIndexedSnap);
  if (!out.length && recvExpr && scopes && !isKnownEmptyArrayValue(recvExpr, scopes)) {
    out = [{ fns: [], isTailSummary: true, canInsertBefore: true }];
  }
  for (const argSnap of rawArgSnaps) {
    if (argSnap?.indexed?.length) {
      out = appendSegmentSnaps(out, argSnap.indexed.map(preserveIndexedSnap));
    } else if (!isNonElementEmptyArraySnap(argSnap)) {
      out = appendSegmentSnaps(out, [toCleanIndexedSnap(argSnap)]);
    }
  }
  return out.length ? boundIndexedOrigins(out) : [];
}

function snapshotArrayCopyElems(callee, makeSnap, lookupList, callIndexedSource, scopes = null) {
  if (!isMemberLike(callee) || !ARRAY_NEW_COPY_METHODS.has(memberPropName(callee))) return null;
  return collectArrayElementSnaps(callee.object, makeSnap, lookupList, callIndexedSource, scopes);
}

function isZeroAtArg(arg) {
  return !arg || isUndefinedExpr(arg) || staticSignedInt(arg) === 0 || staticStringValue(arg) === '0';
}

function parseStaticAtIndex(arg) {
  if (!arg || isUndefinedExpr(arg)) return 0;
  const n = staticSignedInt(arg);
  if (n !== null) return n;
  const s = staticStringValue(arg);
  return s !== null && /^-?\d+$/.test(s.trim()) ? Number(s.trim()) : null;
}

function snapshotArrayAtElems(callee, makeSnap, lookupList, callIndexedSource, scopes = null) {
  if (!isNamedProp(callee, 'at')) return null;
  return collectArrayElementSnaps(callee.object, makeSnap, lookupList, callIndexedSource, scopes);
}

function resolveArrayAtSnap(elems, rawArgSnaps) {
  if (!elems?.length) return null;
  if (!rawArgSnaps.length) return getIndexedSnapAt(elems, 0);
  const idx = parseStaticAtIndex(rawArgSnaps[0]?.expr);
  if (idx === null) return mergeIterableElementSnaps(elems);
  if (idx >= 0) return getIndexedSnapAt(elems, idx);
  if (elems.some((s) => Boolean(s?.isTailSummary || s?.canInsertBefore))) return mergeIterableElementSnaps(elems);
  const pos = elems.length + idx;
  return pos >= 0 ? (elems[pos] || null) : null;
}

function snapshotArrayIterReceiver(callee, makeSnap, lookupList, callIndexedSource, scopes = null) {
  const method = memberPropName(callee);
  if (!ARRAY_ITER_METHODS.has(method) && !ARRAY_REDUCE_METHODS.has(method)) return null;
  return {
    method,
    elems: collectArrayElementSnaps(callee.object, makeSnap, lookupList, callIndexedSource, scopes),
    isKnownEmpty: isKnownEmptyArrayExpr(callee.object),
  };
}

const MUTATING_EXPR_TYPES = new Set([
  'AssignmentExpression', 'UpdateExpression', 'CallExpression', 'OptionalCallExpression',
  'NewExpression', 'AwaitExpression', 'YieldExpression', 'SpreadElement',
]);

function exprMayMutate(node) {
  if (!node || typeof node !== 'object' || !node.type) return false;
  if (FUNC_NODE_TYPES.has(node.type)) return false;
  if (MUTATING_EXPR_TYPES.has(node.type)) return true;
  if (node.type === 'UnaryExpression' && node.operator === 'delete') return true;
  for (const key of Object.keys(node)) {
    if (SKIP_AST_KEYS.has(key)) continue;
    const val = node[key];
    if (!val || typeof val !== 'object') continue;
    if (Array.isArray(val) ? val.some(exprMayMutate) : exprMayMutate(val)) return true;
  }
  return false;
}

function stripThinkingHasMutatingLaterArg(callNode, indirectKind) {
  const args = callNode.arguments || [];
  if (indirectKind === 'apply') {
    if (args.length > 2 || args[0]?.type === 'SpreadElement' || args[1]?.type !== 'ArrayExpression') return true;
    const elems = args[1].elements || [];
    if (elems[0]?.type === 'SpreadElement') return true;
    return elems.slice(1).some(exprMayMutate);
  }
  const startIdx = indirectKind === 'call' ? 2 : 1;
  if (args.slice(0, startIdx).some((a) => a?.type === 'SpreadElement')) return true;
  return args.slice(startIdx).some(exprMayMutate);
}

function collectArrayExprElements(elements, makeSnap, lookupList, callIndexedSource, scopes = null) {
  let out = [];
  for (const el of elements || []) {
    if (!el) {
      out = appendSegmentSnaps(out, [{ expr: null, fns: [], maybeUndefined: true }]);
    } else if (el.type === 'SpreadElement') {
      const seg = collectArrayElementSnaps(el.argument, makeSnap, lookupList, callIndexedSource, scopes).map(preserveIndexedSnap);
      if (seg.length) out = appendSegmentSnaps(out, seg);
      else if (!isKnownEmptyArrayValue(el.argument, scopes, callIndexedSource)) {
        out = appendSegmentSnaps(out, [{ expr: el, fns: [], isTailSummary: true, canInsertBefore: true }]);
      }
    } else {
      out = appendSegmentSnaps(out, [makeSnap(el)]);
    }
  }
  return out;
}

function wrapSettledElemSnap(elemSnap) {
  const cleanVal = toCleanIndexedSnap(elemSnap);
  const props = new Map();
  setPropMapEntry(props, 'status', CLEAN_DEF_PROP_SNAP);
  setPropMapEntry(props, 'value', isInterestingPropSnap(cleanVal) ? cleanVal : makeCleanPropSnap(cleanVal, 'value'));
  return {
    isRawResp: false,
    isRawContent: false,
    isTailSummary: Boolean(elemSnap?.isTailSummary),
    maybeUndefined: Boolean(elemSnap?.maybeUndefined),
    canInsertBefore: Boolean(elemSnap?.canInsertBefore),
    maybeNonCallable: true,
    kind: 0,
    fns: [],
    getters: null,
    indexed: null,
    props,
    arrayRefs: null,
    objRefs: null,
  };
}

function collectPromiseAllSettledElems(argExpr, makeSnap, lookupList, callIndexedSource, scopes) {
  let elems = collectArrayElementSnaps(argExpr, makeSnap, lookupList, callIndexedSource, scopes);
  if (!elems.length) {
    elems = extractArrayLikeObjectElems(argExpr, makeSnap, scopes, callIndexedSource);
  }
  return elems.map(wrapSettledElemSnap);
}

function collectArrayElementSnaps(expr, makeSnap, lookupList, callIndexedSource = null, scopes = null) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur) return [];
  if (isPromiseStaticCall(cur, 'all')) {
    return collectArrayElementSnaps(cur.arguments[0], makeSnap, lookupList, callIndexedSource, scopes);
  }
  if (isPromiseStaticCall(cur, 'allSettled')) {
    return collectPromiseAllSettledElems(cur.arguments[0], makeSnap, lookupList, callIndexedSource, scopes);
  }
  if (cur.type === 'ArrayExpression') {
    const cached = callIndexedSource?.arraySnaps?.get(cur);
    if (cached) return cached.slice();
    return collectArrayExprElements(cur.elements, makeSnap, lookupList, callIndexedSource, scopes);
  }
  const refKey = identOrThisName(cur);
  if (refKey) return (lookupList(refKey) || []).slice();
  const callList = lookupCallIndexed(callIndexedSource, cur);
  if (callList) return callList.slice();
  const indexed = resolveIndexedElements(cur, makeSnap, lookupList, callIndexedSource, scopes);
  if (indexed) return indexed;
  if (scopes && isMemberLike(cur)) {
    const propOrigin = lookupPropOrigin(scopes, cur, callIndexedSource);
    if (propOrigin?.indexed?.length) return propOrigin.indexed.slice();
  }
  return collectBranchArrayElementSnaps(cur, makeSnap, lookupList, collectArrayElementSnaps, callIndexedSource);
}

function mergeIterableElementSnaps(snaps, depth = 0) {
  return {
    isRawResp: snaps.some((s) => Boolean(s && s.isRawResp)),
    isRawContent: snaps.some((s) => Boolean(s && s.isRawContent)),
    maybeUndefined: snaps.some((s) => Boolean(s && s.maybeUndefined)),
    canInsertBefore: snaps.some((s) => Boolean(s && s.canInsertBefore)),
    maybeNonCallable: snaps.some((s) => Boolean(s && s.maybeNonCallable)),
    kind: snaps.reduce((acc, s) => acc | (s ? (s.kind || 0) : 0), 0),
    fns: snaps.reduce((acc, s) => mergeUniqueFnLists(acc, (s && s.fns) || []), []),
    getters: snaps.reduce((acc, s) => mergeUniqueFnLists(acc, (s && s.getters) || []), []),
    indexed: mergeNestedIndexedList(snaps, depth),
    props: snaps.reduce((acc, s, i) => (i === 0 ? cloneSinglePropMap(s?.props, depth) : mergeSinglePropMaps(acc, s?.props, depth)), null),
    arrayRefs: snaps.reduce((acc, s) => unionRefSets(acc, s?.arrayRefs), null),
    objRefs: snaps.reduce((acc, s, i) => (i === 0 ? cloneNonEmptySet(s?.objRefs) : joinBranchObjRefs(acc, s?.objRefs)), null),
  };
}

function hasInterestingSnap(snaps) {
  return Boolean(
    snaps && snaps.some((s) => s && (
      s.isRawResp || s.isRawContent || s.maybeUndefined || s.canInsertBefore || s.maybeNonCallable || s.kind
      || (s.fns && s.fns.length) || (s.getters && s.getters.length)
      || (s.indexed && s.indexed.length) || propMapHasInteresting(s.props) || (s.arrayRefs && s.arrayRefs.size)
    )),
  );
}

function boundIndexedOrigins(snaps, depth = 0) {
  if (!snaps) return [];
  const tailIdx = snaps.findIndex((s) => s?.isTailSummary);
  if (tailIdx < 0 && snaps.length <= MAX_INDEXED_ORIGINS) return snaps.slice();
  const cut = tailIdx >= 0 ? Math.min(tailIdx, MAX_INDEXED_ORIGINS - 1) : MAX_INDEXED_ORIGINS - 1;
  const head = snaps.slice(0, cut);
  head.push({ ...mergeIterableElementSnaps(snaps.slice(cut), depth), isTailSummary: true });
  return head;
}

function resolveIndexedListExpr(init, makeSnap, lookupList, callIndexedSource = null, scopes = null) {
  const snaps = collectArrayElementSnaps(init, makeSnap, lookupList, callIndexedSource, scopes);
  return snaps.length ? boundIndexedOrigins(snaps) : null;
}

function toCleanIndexedSnap(rawSnap, forceTail = false, depth = 0) {
  const s = rawSnap || {};
  return {
    isRawResp: Boolean(s.isRawResp),
    isRawContent: Boolean(s.isRawContent),
    isTailSummary: Boolean(forceTail || s.isTailSummary),
    maybeUndefined: Boolean(s.maybeUndefined),
    canInsertBefore: false,
    maybeNonCallable: Boolean(s.maybeNonCallable),
    kind: s.kind || 0,
    fns: s.fns || [],
    getters: s.getters?.length ? s.getters.slice() : null,
    indexed: s.indexed?.length ? cloneNestedIndexed(s.indexed, depth) : null,
    props: s.props?.size ? cloneSinglePropMap(s.props, depth) : null,
    arrayRefs: cloneNonEmptySet(s.arrayRefs),
    objRefs: cloneNonEmptySet(s.objRefs),
  };
}

function buildPushCandidates(prev, cleanPush, tailIdx) {
  const candidates = [];
  for (let i = 0; i < prev.length; i += 1) {
    if (!prev[i]?.canInsertBefore) continue;
    candidates.push([...prev.slice(0, i).map((s) => ({ ...s, canInsertBefore: false })), ...cleanPush]);
  }
  if (tailIdx >= 0) {
    const next = prev.slice();
    next[tailIdx] = {
      ...mergeIterableElementSnaps([prev[tailIdx], ...cleanPush]),
      isTailSummary: true,
      canInsertBefore: false,
    };
    candidates.push(next);
  } else {
    candidates.push([...prev.map((s) => ({ ...s, canInsertBefore: false })), ...cleanPush]);
  }
  return candidates;
}

function computePushedList(prev, pushSnaps, isKnownDefined) {
  if (!pushSnaps?.length) return prev.slice();
  if (!isKnownDefined && prev.length === 0) {
    return [toCleanIndexedSnap(mergeIterableElementSnaps(pushSnaps), true)];
  }
  const cleanPush = pushSnaps.map((s) => toCleanIndexedSnap(s, !isKnownDefined));
  const tailIdx = prev.findIndex((s) => s?.isTailSummary);
  const candidates = buildPushCandidates(prev, cleanPush, tailIdx);
  let merged = boundIndexedOrigins(candidates[0]);
  for (let i = 1; i < candidates.length; i += 1) {
    merged = mergeSnapListsByIndex(merged, boundIndexedOrigins(candidates[i]));
  }
  return merged;
}

function appendIndexedOrigins(owner, name, pushSnaps, isKnownDefined) {
  if (!owner || !pushSnaps?.length) return;
  const prev = (owner.indexedOrigins.get(name) || []).slice();
  owner.indexedOrigins.set(name, computePushedList(prev, pushSnaps, isKnownDefined));
}

function computeSlotUpdatedList(prevList, idx, rawSnap, isDirectEqual) {
  const cleanSnap = toCleanIndexedSnap(rawSnap);
  const prev = prevList.slice();
  const tailIdx = prev.findIndex((s) => s?.isTailSummary);
  if (idx < MAX_INDEXED_ORIGINS && (tailIdx < 0 || idx < tailIdx)) {
    while (prev.length <= idx) prev.push({ fns: [] });
    prev[idx] = isDirectEqual ? cleanSnap : mergeSnapListsByIndex([prev[idx]], [cleanSnap])[0];
    return hasInterestingSnap(prev) ? boundIndexedOrigins(prev) : [];
  }
  const cut = tailIdx >= 0 ? tailIdx : MAX_INDEXED_ORIGINS - 1;
  while (prev.length < cut) prev.push({ fns: [] });
  prev[cut] = { ...mergeIterableElementSnaps([prev[cut] || { fns: [] }, cleanSnap]), isTailSummary: true };
  return hasInterestingSnap(prev) ? prev : [];
}

function updateIndexedOriginSlot(owner, name, idx, rawSnap, isDirectEqual) {
  if (!owner || idx < 0) return;
  const prev = owner.indexedOrigins.get(name) || [];
  owner.indexedOrigins.set(name, computeSlotUpdatedList(prev, idx, rawSnap, isDirectEqual));
}

function computeDynamicUpdatedList(cur, snap) {
  const clean = toCleanIndexedSnap(snap);
  if (!cur.length) {
    return hasInterestingSnap([clean]) ? [{ ...clean, isTailSummary: true }] : [];
  }
  const merged = cur.map((slot) => mergeTwoSnaps(slot || {}, clean));
  if (!merged[merged.length - 1].isTailSummary) merged.push({ ...clean, isTailSummary: true });
  return hasInterestingSnap(merged) ? boundIndexedOrigins(merged) : [];
}

function updateDynamicIndexedOrigin(scope, name, snap) {
  if (!scope) return;
  const cur = (scope.indexedOrigins.get(name) || []).slice();
  scope.indexedOrigins.set(name, computeDynamicUpdatedList(cur, snap));
}

function computeStaticLengthNext(prevList, lenVal) {
  if (lenVal === 0) return [];
  const targetLen = Math.min(MAX_INDEXED_ORIGINS, lenVal);
  const tailIdx = prevList.findIndex((s) => s?.isTailSummary);
  if (tailIdx >= 0 && targetLen <= tailIdx) return prevList.slice(0, targetLen);
  if (tailIdx >= 0) {
    const next = prevList.slice(0, tailIdx + 1);
    if (lenVal > prevList.length) next[tailIdx] = { ...next[tailIdx], maybeUndefined: true };
    return next;
  }
  const next = prevList.slice(0, targetLen);
  while (next.length < targetLen) next.push({ fns: [], maybeUndefined: true });
  return lenVal > MAX_INDEXED_ORIGINS ? boundIndexedOrigins(next) : next;
}

function computeLengthUpdatedList(prevList, lenVal, isExact) {
  if (lenVal === null || lenVal < 0) {
    if (!prevList.length) return [];
    return prevList.map((s, i) => ({
      ...s,
      maybeUndefined: true,
      canInsertBefore: i === 0 ? true : Boolean(s.canInsertBefore),
    }));
  }
  const exactNext = computeStaticLengthNext(prevList, lenVal);
  if (isExact) return exactNext;
  if (lenVal === 0) {
    return prevList.length
      ? prevList.map((s, i) => (i === 0 ? { ...s, canInsertBefore: true } : s))
      : [];
  }
  return mergeSnapListsByIndex(prevList, exactNext);
}

function isFallbackArrayBinding(owner, name) {
  return Boolean(owner && (owner.arrayRefs?.has(name) || owner.indexedOrigins?.get(name)?.length));
}

function collectArrayLengthTargets(leftExpr, ownerLookup, scopes, preLeftRefs, callIndexedSource) {
  const targetRefs = preLeftRefs || resolveExprArrayRefs(scopes, leftExpr.object, callIndexedSource);
  const fallbackName = identOrThisName(leftExpr.object);
  const fallbackOwner = fallbackName ? ownerLookup(fallbackName) : null;
  const useFallback = Boolean(targetRefs?.size) || isFallbackArrayBinding(fallbackOwner, fallbackName);
  const targets = collectAliasedTargets(
    scopes,
    targetRefs,
    useFallback ? fallbackOwner : null,
    useFallback ? fallbackName : null,
  );
  return { targetRefs, targets };
}

function applyArrayLengthAssign({
  leftExpr,
  rightExpr,
  ownerLookup,
  isDirectEqual,
  walkFn,
  afterFn,
  scopes,
  preLeftRefs = null,
  callIndexedSource = null,
}) {
  if (!isNamedProp(leftExpr, 'length')) return false;
  const { targetRefs, targets } = collectArrayLengthTargets(leftExpr, ownerLookup, scopes, preLeftRefs, callIndexedSource);
  if (!targets.length && !targetRefs?.size) return false;
  const lenVal = isDirectEqual ? staticSignedInt(rightExpr) : null;
  for (const target of targets) {
    const prev = target.scope.indexedOrigins.get(target.name) || [];
    target.scope.indexedOrigins.set(
      target.name,
      computeLengthUpdatedList(prev, lenVal, isDirectEqual && target.isExact),
    );
  }
  const nested = mutateNestedArrayRefsInScopes(scopes, targetRefs, (s, isExact) => {
    const nextIdx = computeLengthUpdatedList(s.indexed || [], lenVal, isDirectEqual && isExact);
    return finalizeMutatedSnap({ ...s, indexed: nextIdx.length ? nextIdx : null });
  });
  if (!targets.length && !nested) return false;
  if (isDirectEqual) walkMemberChildren(leftExpr, walkFn);
  else walkFn(leftExpr);
  afterFn();
  return true;
}

function walkMemberChildren(node, walkFn) {
  if (!node) return;
  if (isMemberLike(node)) {
    if (node.object) walkFn(node.object);
    if (node.computed && node.property) walkFn(node.property);
    return;
  }
  walkFn(node);
}

function applyArrayElemAssign({ leftExpr, ownerLookup, makeSnap, isDirectEqual, walkFn, afterFn, scopes, preLeftRefs = null, callIndexedSource = null }) {
  const elemIdx = staticArrayIndex(leftExpr);
  const isDyn = elemIdx < 0 && isDynamicComputedIndex(leftExpr);
  if (elemIdx < 0 && !isDyn) return false;
  const fallbackName = identOrThisName(leftExpr?.object);
  const fallbackOwner = fallbackName ? ownerLookup(fallbackName) : null;
  const targetRefs = preLeftRefs || resolveExprArrayRefs(scopes, leftExpr.object, callIndexedSource);
  const targets = collectAliasedTargets(scopes, targetRefs, fallbackOwner, fallbackName);
  if (!targets.length && !targetRefs?.size) return false;
  const rhsSnap = makeSnap();
  for (const target of targets) {
    if (elemIdx >= 0) updateIndexedOriginSlot(target.scope, target.name, elemIdx, rhsSnap, isDirectEqual && target.isExact);
    else updateDynamicIndexedOrigin(target.scope, target.name, rhsSnap);
  }
  const nested = mutateNestedArrayRefsInScopes(scopes, targetRefs, (s, isExact) => {
    const prev = s.indexed || [];
    const nextIdx = elemIdx >= 0
      ? computeSlotUpdatedList(prev, elemIdx, rhsSnap, isDirectEqual && isExact)
      : computeDynamicUpdatedList(prev, rhsSnap);
    return finalizeMutatedSnap({ ...s, indexed: nextIdx.length ? nextIdx : null });
  });
  if (!targets.length && !nested) return false;
  if (isDirectEqual) walkMemberChildren(leftExpr, walkFn);
  else walkFn(leftExpr);
  afterFn();
  return true;
}

function indirectCallKind(callee) {
  if (isNamedProp(callee, 'call')) return 'call';
  if (isNamedProp(callee, 'apply')) return 'apply';
  return null;
}

function collectCallArgSnaps(node, indirectKind, walkFn, makeSnap, lookupList, callIndexedSource = null, scopes = null) {
  const args = node.arguments || [];
  if (indirectKind === 'apply' && args.length >= 2 && args[0]?.type !== 'SpreadElement' && args[1]?.type === 'ArrayExpression') {
    if (args[0]) walkFn(args[0]);
    const applyThisSnap = args[0] ? makeSnap(args[0]) : null;
    const effectiveArgSnaps = walkAndCollectArgSnaps(args[1].elements, walkFn, makeSnap, lookupList, callIndexedSource, scopes);
    for (let i = 2; i < args.length; i += 1) walkFn(args[i]);
    return { rawArgSnaps: [], effectiveArgSnaps, applyThisSnap };
  }
  const rawArgSnaps = walkAndCollectArgSnaps(args, walkFn, makeSnap, lookupList, callIndexedSource, scopes);
  if (!indirectKind) return { rawArgSnaps, effectiveArgSnaps: rawArgSnaps, applyThisSnap: null };
  if (indirectKind === 'call') return { rawArgSnaps, effectiveArgSnaps: rawArgSnaps.slice(1), applyThisSnap: null };
  const arrSnap = rawArgSnaps[1] || null;
  const arrExpr = arrSnap ? arrSnap.expr : null;
  const arrElems = collectArrayElementSnaps(arrExpr, makeSnap, lookupList, callIndexedSource, scopes);
  return {
    rawArgSnaps,
    effectiveArgSnaps: arrElems.length
      ? arrElems
      : extractArrayLikeObjectElems(arrExpr, makeSnap, scopes, callIndexedSource, arrSnap?.props),
    applyThisSnap: null,
  };
}

function resolveCallThisSnap(
  calleeTarget, indirectKind, preRecvSnap, rawArgSnaps, applyThisSnap, scopes, callIndexedSource, makeSnap,
) {
  if (indirectKind === 'call') return rawArgSnaps[0] || null;
  if (indirectKind === 'apply') return applyThisSnap || rawArgSnaps[0] || null;
  if (!preRecvSnap) return null;
  if (
    preRecvSnap.objRefs?.size
    && setsIntersect(preRecvSnap.objRefs, resolveExprObjRefs(scopes, calleeTarget.object, callIndexedSource))
  ) {
    return makeSnap(calleeTarget.object);
  }
  return preRecvSnap;
}

function isRawResponseExpr(expr, scopes, hasAnthropicSignal, callReturnOrigins = null) {
  if (!expr || isSafeAnthropicCall(expr, scopes)) return false;
  if (isRawAnthropicCall(expr, hasAnthropicSignal)) return true;
  if (callOriginFlag(callReturnOrigins, expr, 'isRawResp')) return true;
  if (expr.type === 'ObjectExpression') return objectExprHasRawContent(expr, scopes, hasAnthropicSignal, callReturnOrigins);
  if (isObjectAssignRaw(expr, scopes, hasAnthropicSignal, callReturnOrigins)) return true;
  const step = unwrapPromiseStep(expr);
  if (step !== expr) return isRawResponseExpr(step, scopes, hasAnthropicSignal, callReturnOrigins);
  if (isCallLike(expr) && isNamedProp(expr.callee, 'finalMessage') && isRawResponseExpr(expr.callee.object, scopes, hasAnthropicSignal, callReturnOrigins)) {
    return true;
  }
  const branchHit = matchesBranchExpr(expr, (sub) => isRawResponseExpr(sub, scopes, hasAnthropicSignal, callReturnOrigins));
  if (branchHit !== null) return branchHit;
  const refKey = identOrThisName(expr);
  if (refKey) return lookupScopeFlag(scopes, 'rawResponses', refKey);
  if (lookupPropOrigin(scopes, expr, callReturnOrigins)?.isRawResp) return true;
  if (lookupIndexedOrigin(scopes, expr, callReturnOrigins)?.isRawResp) return true;
  return false;
}

function arrayExprHasRawFirst(expr, scopes, hasAnthropicSignal, callReturnOrigins) {
  const first = expr.elements?.[0];
  return Boolean(first?.type === 'SpreadElement' && isRawContentExpr(first.argument, scopes, hasAnthropicSignal, callReturnOrigins));
}

function isArrayFromOrConcatRaw(expr, scopes, hasAnthropicSignal, callReturnOrigins) {
  if (isNamedProp(expr.callee, 'concat')) {
    const recv = expr.callee.object;
    if (isRawContentExpr(recv, scopes, hasAnthropicSignal, callReturnOrigins)) return true;
    const isEmptyArr = recv?.type === 'ArrayExpression' && !(recv.elements && recv.elements.length);
    return Boolean(isEmptyArr && expr.arguments?.[0] && isRawContentExpr(expr.arguments[0], scopes, hasAnthropicSignal, callReturnOrigins));
  }
  if (
    isNamedProp(expr.callee, 'from')
    && expr.callee.object?.type === 'Identifier'
    && expr.callee.object.name === 'Array'
    && expr.arguments?.length === 1
  ) {
    return isRawContentExpr(expr.arguments[0], scopes, hasAnthropicSignal, callReturnOrigins);
  }
  return false;
}

function isRawArrayCopyCall(expr, scopes, hasAnthropicSignal, callReturnOrigins) {
  if (!isCallLike(expr)) return false;
  if (isNamedProp(expr.callee, 'slice')) {
    const arg0 = expr.arguments?.[0];
    if (arg0 && (arg0.type !== 'NumericLiteral' || arg0.value !== 0)) return false;
    return isRawContentExpr(expr.callee.object, scopes, hasAnthropicSignal, callReturnOrigins);
  }
  return isArrayFromOrConcatRaw(expr, scopes, hasAnthropicSignal, callReturnOrigins);
}

function isRawContentExpr(expr, scopes, hasAnthropicSignal, callReturnOrigins = null) {
  if (!expr) return false;
  if (callOriginFlag(callReturnOrigins, expr, 'isRawContent')) return true;
  if (expr.type === 'ArrayExpression') return arrayExprHasRawFirst(expr, scopes, hasAnthropicSignal, callReturnOrigins);
  if (isRawArrayCopyCall(expr, scopes, hasAnthropicSignal, callReturnOrigins)) return true;
  const step = unwrapPromiseStep(expr);
  if (step !== expr) return isRawContentExpr(step, scopes, hasAnthropicSignal, callReturnOrigins);
  const branchHit = matchesBranchExpr(expr, (sub) => isRawContentExpr(sub, scopes, hasAnthropicSignal, callReturnOrigins));
  if (branchHit !== null) return branchHit;
  if (isNamedProp(expr, 'content')) return isRawResponseExpr(expr.object, scopes, hasAnthropicSignal, callReturnOrigins);
  const refKey = identOrThisName(expr);
  if (refKey) return lookupScopeFlag(scopes, 'rawContentArrays', refKey);
  if (lookupPropOrigin(scopes, expr, callReturnOrigins)?.isRawContent) return true;
  if (lookupIndexedOrigin(scopes, expr, callReturnOrigins)?.isRawContent) return true;
  return false;
}

function newAnthropicScope(isFnScope = false) {
  const scopeId = nextScopeId;
  nextScopeId += 1;
  return {
    scopeId,
    rawResponses: new Map(),
    rawContentArrays: new Map(),
    localFns: new Map(),
    indexedOrigins: new Map(),
    arrayRefs: new Map(),
    objRefs: new Map(),
    propOrigins: new Map(),
    maybeUndefined: new Map(),
    maybeNonCallable: new Map(),
    safeHelpers: new Map(),
    isFnScope,
  };
}

function findFunctionScopeIdx(scopes) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].isFnScope) return i;
  }
  return 0;
}

function bindPatternClean(pattern, scope) {
  for (const name of collectPatternIdentifiers(pattern)) {
    scope.rawResponses.set(name, false);
    scope.rawContentArrays.set(name, false);
    scope.indexedOrigins.set(name, []);
    scope.arrayRefs.delete(name);
    scope.objRefs.delete(name);
    scope.propOrigins.delete(name);
    scope.maybeUndefined.set(name, false);
    scope.maybeNonCallable.set(name, false);
    scope.safeHelpers?.set(name, SAFE_NONE);
    setLocalFn(scope, name, null);
  }
}

function bindPatternIfMissing(pattern, scope) {
  for (const name of collectPatternIdentifiers(pattern)) {
    if (!scope.rawResponses.has(name)) scope.rawResponses.set(name, false);
    if (!scope.rawContentArrays.has(name)) scope.rawContentArrays.set(name, false);
    if (!scope.indexedOrigins.has(name)) scope.indexedOrigins.set(name, []);
    if (!scope.maybeUndefined.has(name)) scope.maybeUndefined.set(name, true);
    if (!scope.maybeNonCallable.has(name)) scope.maybeNonCallable.set(name, true);
    if (!scope.localFns.has(name)) setLocalFn(scope, name, null);
  }
}

function hoistBlockFunctions(stmts, scope, depth) {
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'FunctionDeclaration' || !stmt.id?.name) continue;
    setLocalFn(scope, stmt.id.name, { node: stmt, depth });
    scope.rawResponses.set(stmt.id.name, false);
    scope.rawContentArrays.set(stmt.id.name, false);
    scope.maybeUndefined.set(stmt.id.name, false);
    scope.maybeNonCallable.set(stmt.id.name, false);
  }
}

function getHelperCache(cacheMap, fnNode) {
  let cache = cacheMap.get(fnNode);
  if (!cache) {
    cache = new Map();
    cacheMap.set(fnNode, cache);
  }
  return cache;
}

function recordObjectPatternContent(pattern, scopesOrScope, useOwners, recordHit, node) {
  const ownerFor = (name) => (useOwners ? findBindingScope(scopesOrScope, name) : scopesOrScope);
  let extractedContent = false;
  let restName = null;
  for (const prop of pattern.properties || []) {
    if (prop.type === 'RestElement') {
      if (prop.argument?.type === 'Identifier') restName = prop.argument.name;
      continue;
    }
    if (prop.type !== 'ObjectProperty' || propKeyName(prop) !== 'content') continue;
    extractedContent = true;
    const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
    if (target?.type === 'Identifier') {
      ownerFor(target.name).rawContentArrays.set(target.name, true);
    } else if (target?.type === 'ArrayPattern' && target.elements?.[0] && recordHit) {
      recordHit(node);
    }
  }
  if (restName && !extractedContent) {
    ownerFor(restName).rawResponses.set(restName, true);
  }
}

function recordRawContentBinding(decl, cur, { isRawResp, isRawContent, isObjFromRaw }, recordHit) {
  if (!decl.init) return;
  if (decl.id?.type === 'Identifier') {
    if (isRawResp) cur.rawResponses.set(decl.id.name, true);
    if (isRawContent) cur.rawContentArrays.set(decl.id.name, true);
    return;
  }
  if (decl.id?.type === 'ObjectPattern' && isObjFromRaw) {
    recordObjectPatternContent(decl.id, cur, false, recordHit, decl);
  }
}

function clearAssignedPattern(pattern, scopes) {
  for (const name of collectPatternIdentifiers(pattern)) {
    const owner = findBindingScope(scopes, name);
    owner.rawResponses.set(name, false);
    owner.rawContentArrays.set(name, false);
    owner.indexedOrigins.set(name, []);
    owner.arrayRefs.delete(name);
    owner.objRefs.delete(name);
    owner.propOrigins.delete(name);
    owner.maybeUndefined.set(name, false);
    owner.maybeNonCallable.set(name, false);
    owner.safeHelpers?.set(name, SAFE_NONE);
    setLocalFn(owner, name, null);
  }
}

function applyObjectPatternAssign(pattern, isRawResp, scopes, recordHit, node) {
  clearAssignedPattern(pattern, scopes);
  if (isRawResp) recordObjectPatternContent(pattern, scopes, true, recordHit, node);
}

const SCOPE_BLOCK_TYPES = new Set(['BlockStatement', 'CatchClause']);
const LOOP_NODE_TYPES = new Set(['WhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement']);
const FUNC_NODE_TYPES = new Set([
  'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression',
  'ObjectMethod', 'ClassMethod', 'ClassPrivateMethod',
]);

function cloneIndexedMap(src) {
  return new Map(Array.from(src.entries(), ([k, v]) => [k, v.slice()]));
}

function mergeIndexedOriginMaps(dst, src) {
  for (const [k, list] of src.entries()) {
    const prev = dst.get(k);
    dst.set(k, prev ? mergeSnapListsByIndex(prev, list) : list.slice());
  }
}

function indexedOriginMapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, list] of a.entries()) {
    const bl = b.get(k);
    if (!bl || list.length !== bl.length) return false;
    for (let i = 0; i < list.length; i += 1) {
      if (snapCacheTag(list[i]) !== snapCacheTag(bl[i])) return false;
    }
  }
  return true;
}

function cloneScopes(stack) {
  return stack.map((s) => ({
    scopeId: s.scopeId,
    rawResponses: new Map(s.rawResponses),
    rawContentArrays: new Map(s.rawContentArrays),
    localFns: new Map(s.localFns),
    indexedOrigins: cloneIndexedMap(s.indexedOrigins),
    arrayRefs: cloneRefMap(s.arrayRefs),
    objRefs: cloneObjRefMap(s.objRefs),
    propOrigins: clonePropOriginMap(s.propOrigins),
    maybeUndefined: new Map(s.maybeUndefined),
    maybeNonCallable: new Map(s.maybeNonCallable),
    safeHelpers: new Map(s.safeHelpers),
    isFnScope: Boolean(s.isFnScope),
  }));
}

function mergeSafeHelperMaps(dst, src) {
  if (!dst?.size && !src?.size) return;
  const keys = new Set([...dst.keys(), ...src.keys()]);
  for (const k of keys) {
    const both = (dst.get(k) || SAFE_NONE) & (src.get(k) || SAFE_NONE);
    if (both) dst.set(k, both);
    else if (dst.has(k) || src.has(k)) dst.set(k, SAFE_NONE);
  }
}

function mergeScopeMaps(dst, src) {
  for (const [k, v] of src.entries()) {
    if (v || !dst.has(k)) dst.set(k, Boolean(dst.get(k)) || Boolean(v));
  }
}

function mergeFnMaps(dst, src) {
  for (const [k, entries] of src.entries()) {
    const existing = dst.get(k);
    if (!existing) { dst.set(k, entries || []); continue; }
    if (!entries?.length) continue;
    dst.set(k, mergeUniqueFnLists(existing, entries));
  }
}

function fnMapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    const bv = b.get(k);
    if (!bv || v.length !== bv.length || v.some((e, idx) => !isSameFnEntry(e, bv[idx]))) return false;
  }
  return true;
}

function joinScopes(a, b) {
  const out = cloneScopes(a);
  const count = Math.min(out.length, b.length);
  for (let i = 0; i < count; i += 1) {
    mergeScopeMaps(out[i].rawResponses, b[i].rawResponses);
    mergeScopeMaps(out[i].rawContentArrays, b[i].rawContentArrays);
    mergeScopeMaps(out[i].maybeUndefined, b[i].maybeUndefined);
    mergeScopeMaps(out[i].maybeNonCallable, b[i].maybeNonCallable);
    mergeFnMaps(out[i].localFns, b[i].localFns);
    mergeIndexedOriginMaps(out[i].indexedOrigins, b[i].indexedOrigins);
    mergeRefMaps(out[i].arrayRefs, b[i].arrayRefs);
    mergeObjRefMaps(out[i].objRefs, b[i].objRefs);
    mergePropOriginMaps(out[i].propOrigins, b[i].propOrigins);
    mergeSafeHelperMaps(out[i].safeHelpers, b[i].safeHelpers);
  }
  return out;
}

function joinOptionalScopes(a, b, joinFn = joinScopes) {
  if (a && b) return joinFn(a, b);
  return a || b || null;
}

function combineBranches(a, b, joinFn = joinScopes) {
  if (a.terminated && b.terminated) return { scopes: a.scopes, terminated: true };
  if (a.terminated) return { scopes: b.scopes, terminated: false };
  if (b.terminated) return { scopes: a.scopes, terminated: false };
  return { scopes: joinFn(a.scopes, b.scopes), terminated: false };
}

function findJumpTarget(targets, labelName, loopsOnly) {
  for (let i = targets.length - 1; i >= 0; i -= 1) {
    const t = targets[i];
    if (loopsOnly && t.kind !== 'loop') continue;
    if (labelName && t.label !== labelName) continue;
    if (!labelName && t.kind === 'block') continue;
    return t;
  }
  return null;
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    if (!b.has(k) || b.get(k) !== v) return false;
  }
  return true;
}

function scopesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      !mapsEqual(a[i].rawResponses, b[i].rawResponses)
      || !mapsEqual(a[i].rawContentArrays, b[i].rawContentArrays)
      || !mapsEqual(a[i].maybeUndefined, b[i].maybeUndefined)
      || !mapsEqual(a[i].maybeNonCallable, b[i].maybeNonCallable)
      || !fnMapsEqual(a[i].localFns, b[i].localFns)
      || !indexedOriginMapsEqual(a[i].indexedOrigins, b[i].indexedOrigins)
      || !refMapsEqual(a[i].arrayRefs, b[i].arrayRefs)
      || !objRefMapsEqual(a[i].objRefs, b[i].objRefs)
      || !propOriginMapsEqual(a[i].propOrigins, b[i].propOrigins)
      || !mapsEqual(a[i].safeHelpers, b[i].safeHelpers)
    ) {
      return false;
    }
  }
  return true;
}

function taintFromOrigins(target, idx, isRawResp, isRawContent) {
  if (!target) return null;
  if (target.type === 'Identifier') {
    if (isRawResp && isRawContent) return { idx, kind: 'rawBoth', name: target.name };
    if (isRawResp) return { idx, kind: 'rawResp', name: target.name };
    if (isRawContent) return { idx, kind: 'rawContent', name: target.name };
    return null;
  }
  if (target.type === 'ObjectPattern' && isRawResp) return { idx, kind: 'objFromRaw', pattern: target };
  if (target.type === 'ArrayPattern' && isRawContent) return { idx, kind: 'arrFromRaw', pattern: target };
  return null;
}

function collectHelperParamTaint(param, arg, idx, scopes, hasAnthropicSignal, callReturnOrigins = null) {
  const target = param?.type === 'AssignmentPattern' ? param.left : param;
  if (!target) return null;
  return taintFromOrigins(
    target,
    idx,
    isRawResponseExpr(arg, scopes, hasAnthropicSignal, callReturnOrigins),
    isRawContentExpr(arg, scopes, hasAnthropicSignal, callReturnOrigins),
  );
}

function applyHelperParamTaint(t, fnScope, recordHit) {
  if (t.kind === 'rawBoth') {
    fnScope.rawResponses.set(t.name, true);
    fnScope.rawContentArrays.set(t.name, true);
    return;
  }
  if (t.kind === 'rawResp') fnScope.rawResponses.set(t.name, true);
  else if (t.kind === 'rawContent') fnScope.rawContentArrays.set(t.name, true);
  else if (t.kind === 'objFromRaw') recordObjectPatternContent(t.pattern, fnScope, false, recordHit, t.pattern);
  else if (t.kind === 'arrFromRaw' && t.pattern.elements?.[0]) recordHit(t.pattern);
}

function applyNestedIndexedToTarget(target, snap, scope, bindRecurse) {
  if (!snap.indexed?.length || !target) return;
  if (target.type === 'Identifier') scope.indexedOrigins.set(target.name, snap.indexed.slice());
  else if (target.type === 'ArrayPattern') bindRecurse(target, snap.indexed, scope);
}

function applySnapExtrasToScope(el, target, snap, targetScope, bindRecurse) {
  if (target?.type === 'Identifier' && snap.fns?.length) addLocalFns(targetScope, target.name, snap.fns);
  if (target?.type === 'Identifier' && snap.arrayRefs?.size) targetScope.arrayRefs.set(target.name, new Set(snap.arrayRefs));
  if (target?.type === 'Identifier' && snap.objRefs?.size) targetScope.objRefs.set(target.name, new Set(snap.objRefs));
  if (target?.type === 'Identifier' && snap.props?.size) targetScope.propOrigins.set(target.name, cloneSinglePropMap(snap.props));
  applyNestedIndexedToTarget(target, snap, targetScope, bindRecurse);
  if (el.type === 'Identifier' && snap.maybeUndefined) targetScope.maybeUndefined.set(el.name, true);
}

const MAX_RECURSIVE_HELPER_PASSES = 6;

function mergeCallArgSnapLists(a, b) {
  const len = Math.max(a.length, b.length);
  const out = [];
  for (let i = 0; i < len; i += 1) {
    const ai = getIndexedSnapAt(a, i);
    const bi = getIndexedSnapAt(b, i);
    if (ai && bi) out.push(mergeTwoSnaps(ai, bi));
    else if (ai || bi) out.push({ ...toCleanIndexedSnap(ai || bi), maybeUndefined: true });
  }
  return boundIndexedOrigins(out);
}

function mergeHelperResults(prev, next, joinScopesFn, isCron) {
  if (!prev) return next;
  if (!next) return prev;
  const merged = {
    normalOut: joinOptionalScopes(prev.normalOut, next.normalOut, joinScopesFn),
    throwOut: joinOptionalScopes(prev.throwOut, next.throwOut, joinScopesFn),
    returnFns: mergeUniqueFnLists(prev.returnFns || [], next.returnFns || []),
    returnIndexed: mergeOptionalIndexed(prev.returnIndexed, next.returnIndexed),
    returnProps: mergeSinglePropMaps(prev.returnProps, next.returnProps),
  };
  if (isCron) merged.returnKind = (prev.returnKind || 0) | (next.returnKind || 0);
  else {
    merged.returnsRawResp = Boolean(prev.returnsRawResp || next.returnsRawResp);
    merged.returnsRawContent = Boolean(prev.returnsRawContent || next.returnsRawContent);
  }
  return merged;
}

function optionalScopesEqual(a, b, eqFn) {
  if (a === b) return true;
  if (!a || !b) return false;
  return eqFn(a, b);
}

function fnListsEqual(a, b) {
  const al = a || [];
  const bl = b || [];
  if (al.length !== bl.length) return false;
  return al.every((e, i) => isSameFnEntry(e, bl[i]));
}

function indexedListsEqual(a, b) {
  const al = a || [];
  const bl = b || [];
  if (al.length !== bl.length) return false;
  return al.every((s, i) => snapCacheTag(s) === snapCacheTag(bl[i]));
}

function helperResultsEqual(a, b, scopesEqualFn, isCron) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (isCron ? (a.returnKind !== b.returnKind) : (a.returnsRawResp !== b.returnsRawResp || a.returnsRawContent !== b.returnsRawContent)) {
    return false;
  }
  return optionalScopesEqual(a.normalOut, b.normalOut, scopesEqualFn)
    && optionalScopesEqual(a.throwOut, b.throwOut, scopesEqualFn)
    && fnListsEqual(a.returnFns, b.returnFns)
    && indexedListsEqual(a.returnIndexed, b.returnIndexed)
    && singlePropMapsEqual(a.returnProps, b.returnProps);
}

function markIncompleteAncestorHelpers(stack, targetIdx) {
  for (let i = targetIdx + 1; i < stack.length; i += 1) {
    stack[i].usedIncompleteAncestor = true;
  }
}

function evalOptionalMemberGetter({
  node,
  walkFn,
  makeSnap,
  callIndexedSource,
  scopesGet,
  scopesSet,
  terminatedGet,
  cloneFn,
  joinFn,
  evalGettersFn,
}) {
  if (node.object) walkFn(node.object);
  if (node.computed && node.property) walkFn(node.property);
  const propName = memberPropName(node);
  const src = callIndexedSource();
  const map = propName ? resolveObjectPropMap(scopesGet(), node.object, src) : null;
  const origin = map ? (map.get(propName) || map.get(PROP_OVERFLOW_KEY) || null) : null;
  if (!origin?.getters?.length) return;
  const recvSnap = makeSnap(node.object);
  const isOpt = Boolean(node.optional || node.type === 'OptionalMemberExpression');
  const beforeOpt = isOpt ? cloneFn(scopesGet()) : null;
  const retSnap = evalGettersFn(origin.getters, recvSnap, true);
  src?.memberReadSnaps?.set(node, toCleanIndexedSnap(retSnap || { fns: [] }));
  if (beforeOpt) {
    const comb = combineBranches({ scopes: beforeOpt, terminated: false }, { scopes: scopesGet(), terminated: terminatedGet() }, joinFn);
    scopesSet(comb.scopes, comb.terminated);
  }
}

function evalAssignSourceGetters(argSnaps, evalGettersFn) {
  return argSnaps.map((snap, idx) => (
    idx > 0 && snap?.props?.size
      ? { ...snap, props: resolvePropMapGetters(snap.props, snap, evalGettersFn) }
      : snap
  ));
}

// Origin-tracked lexical rule: tracks raw Anthropic SDK responses
// (messages.create, messages.stream, finalMessage, createIbMessage, and
// ledgerCall wrappers around them) and flags blind `content[0]` indexing or
// array destructuring on those responses (including logical fallbacks, renamed
// destructured arrays, and 1-hop local helper calls). Unrelated `.content[0]`
// values (req.body, Twilio, createDeepMessage, stripThinkingBlocks) pass.
function checkBlindAnthropicContentZero(file, src, ast) {
  if (!CONTENT_PRECHECK_RX.test(src) || !RAW_ANTHROPIC_PRECHECK_RX.test(src)) return [];
  const lines = src.split('\n');
  if (!ast) return matchLines(src, /\bcontent\??\.?\[0\]/);
  const hasAnthropicSignal = ANTHROPIC_FILE_SIGNAL_RX.test(src);
  if (!astHasRawAnthropicCall(ast, src)) return [];
  const hasFileStripAlias = fileHasAliasedStripHelper(ast);

  const checkedHelperArgs = new Map();
  const activeHelpers = new Map();
  const activeHelperStack = [];
  const awaitedCalls = new WeakSet();
  let callReturnOrigins = new WeakMap();
  let arrayElementSnaps = new WeakMap();
  let objectPropSnaps = new WeakMap();
  let callReturnProps = new WeakMap();
  let memberReadSnaps = new Map();
  let rawObjRefs = new WeakMap();
  callReturnOrigins.arraySnaps = arrayElementSnaps;
  callReturnOrigins.objPropSnaps = objectPropSnaps;
  callReturnOrigins.propsMap = callReturnProps;
  callReturnOrigins.memberReadSnaps = memberReadSnaps;
  callReturnOrigins.rawObjRefs = rawObjRefs;
  callReturnOrigins.isAnthropic = true;
  callReturnOrigins.hasAnthropicSignal = hasAnthropicSignal;
  let callReturnFns = new WeakMap();
  let scopes = [newAnthropicScope(true)];
  let terminated = false;
  let breakTargets = [];
  let tryThrowStack = [];
  let returnCollector = null;
  let pendingLabel = null;
  const hits = [];
  const seenLines = new Set();

  const recordHit = (node) => {
    const line = node.loc?.start?.line || 1;
    if (seenLines.has(line)) return;
    seenLines.add(line);
    hits.push({ line, excerpt: lineExcerpt(lines, line) });
  };

  const recordPossibleThrow = () => {
    if (!tryThrowStack.length) return;
    const top = tryThrowStack[tryThrowStack.length - 1];
    top.state = joinScopes(top.state, scopes.slice(0, top.baseLen));
  };

  const visitChildren = (node) => {
    for (const key of Object.keys(node)) {
      if (SKIP_AST_KEYS.has(key)) continue;
      const val = node[key];
      if (!val || typeof val !== 'object') continue;
      if (Array.isArray(val)) val.forEach((child) => walk(child));
      else if (val.type) walk(val);
    }
  };

  const walkWithStatus = (node, startScopes) => {
    const savedScopes = scopes;
    const savedTerm = terminated;
    scopes = startScopes;
    terminated = false;
    try {
      walk(node);
      return { scopes, terminated };
    } finally {
      scopes = savedScopes;
      terminated = savedTerm;
    }
  };

  const walkInScopes = (node, startScopes) => walkWithStatus(node, startScopes).scopes;

  const runIsolatedFnBody = (fnScopes, setupParams, body, captureDepth = 0) => {
    const savedScopes = scopes;
    const savedTerm = terminated;
    const savedBreaks = breakTargets;
    const savedTry = tryThrowStack;
    const savedRet = returnCollector;
    const savedLabel = pendingLabel;
    const savedOrigins = callReturnOrigins;
    const savedArraySnaps = arrayElementSnaps;
    const savedObjPropSnaps = objectPropSnaps;
    const savedRetProps = callReturnProps;
    const savedReadSnaps = memberReadSnaps;
    const savedRawObjRefs = rawObjRefs;
    const savedRetFns = callReturnFns;
    scopes = fnScopes;
    terminated = false;
    breakTargets = [];
    tryThrowStack = captureDepth > 0
      ? [{ baseLen: captureDepth, state: cloneScopes(fnScopes.slice(0, captureDepth)) }]
      : [];
    returnCollector = captureDepth > 0
      ? { baseLen: captureDepth, state: null, returnsRawResp: false, returnsRawContent: false, returnFns: [], returnIndexed: null, returnProps: null }
      : null;
    pendingLabel = null;
    callReturnOrigins = new WeakMap();
    arrayElementSnaps = new WeakMap();
    objectPropSnaps = new WeakMap();
    callReturnProps = new WeakMap();
    memberReadSnaps = new Map();
    rawObjRefs = new WeakMap();
    callReturnOrigins.arraySnaps = arrayElementSnaps;
    callReturnOrigins.objPropSnaps = objectPropSnaps;
    callReturnOrigins.propsMap = callReturnProps;
    callReturnOrigins.memberReadSnaps = memberReadSnaps;
    callReturnOrigins.rawObjRefs = rawObjRefs;
    callReturnOrigins.isAnthropic = true;
    callReturnOrigins.hasAnthropicSignal = hasAnthropicSignal;
    callReturnFns = new WeakMap();
    try {
      if (setupParams) setupParams();
      walk(body);
      if (captureDepth <= 0) return null;
      if (body && body.type !== 'BlockStatement') {
        return {
          normalOut: terminated ? null : cloneScopes(scopes.slice(0, captureDepth)),
          throwOut: tryThrowStack[0].state,
          returnsRawResp: !terminated && isRawResponseExpr(body, scopes, hasAnthropicSignal, callReturnOrigins),
          returnsRawContent: !terminated && isRawContentExpr(body, scopes, hasAnthropicSignal, callReturnOrigins),
          returnFns: terminated ? [] : captureReturnFns(
            resolveFnNodes(body, scopes, callReturnFns, callReturnOrigins),
            scopes,
            captureDepth,
            cloneScopes,
            capturedRawSignature,
          ),
          returnIndexed: terminated ? null : captureReturnIndexed(
            resolveAnthropicInitIndexed(body),
            scopes,
            captureDepth,
            cloneScopes,
            capturedRawSignature,
          ),
          returnProps: terminated ? null : captureReturnPropMap(
            collectObjectPropSnaps(body, makeAnthropicSnap, scopes, callReturnOrigins),
            scopes,
            captureDepth,
            cloneScopes,
            capturedRawSignature,
          ),
        };
      }
      const fallthrough = terminated ? null : cloneScopes(scopes.slice(0, captureDepth));
      return {
        normalOut: joinOptionalScopes(returnCollector.state, fallthrough),
        throwOut: tryThrowStack[0].state,
        returnsRawResp: returnCollector.returnsRawResp,
        returnsRawContent: returnCollector.returnsRawContent,
        returnFns: returnCollector.returnFns,
        returnIndexed: returnCollector.returnIndexed,
        returnProps: returnCollector.returnProps,
      };
    } finally {
      scopes = savedScopes;
      terminated = savedTerm;
      breakTargets = savedBreaks;
      tryThrowStack = savedTry;
      returnCollector = savedRet;
      pendingLabel = savedLabel;
      callReturnOrigins = savedOrigins;
      arrayElementSnaps = savedArraySnaps;
      objectPropSnaps = savedObjPropSnaps;
      callReturnProps = savedRetProps;
      memberReadSnaps = savedReadSnaps;
      rawObjRefs = savedRawObjRefs;
      callReturnFns = savedRetFns;
    }
  };

  const bindArrayElementsFromIndexed = (pattern, initIndexed, targetScope) => {
    pattern.elements?.forEach((el, idx) => {
      if (!el) return;
      if (el.type === 'RestElement') {
        const tail = sliceIndexedRest(initIndexed, idx);
        if (el.argument?.type === 'Identifier' && tail.length) targetScope.indexedOrigins.set(el.argument.name, tail);
        else if (el.argument?.type === 'ArrayPattern' && tail.length) bindArrayElementsFromIndexed(el.argument, tail, targetScope);
        return;
      }
      const snap = getIndexedSnapAt(initIndexed, idx);
      if (!snap) return;
      const target = el.type === 'AssignmentPattern' ? el.left : el;
      const t = taintFromOrigins(target, idx, snap.isRawResp, snap.isRawContent);
      if (t) applyHelperParamTaint(t, targetScope, recordHit);
      applySnapExtrasToScope(el, target, snap, targetScope, bindArrayElementsFromIndexed);
    });
  };

  const isDefinedAnthropicExpr = (e, targetScopes = scopes) => isSafeAnthropicCall(e, targetScopes)
    || isRawAnthropicCall(e, hasAnthropicSignal)
    || isPromiseStaticCall(unwrapPromiseStep(e), 'all')
    || isPromiseStaticCall(unwrapPromiseStep(e), 'allSettled')
    || isPromiseSelectCall(unwrapPromiseStep(e))
    || callOriginFlag(callReturnOrigins, e, 'isRawResp')
    || callOriginFlag(callReturnOrigins, e, 'isRawContent')
    || Boolean(lookupCallProps(callReturnOrigins, unwrapPromisePassthrough(e))?.size);

  const isAnthropicMaybeUndefined = (expr, targetScopes = scopes) => isMaybeUndefinedExpr(
    expr,
    (n) => lookupMaybeUndefined(targetScopes, n),
    (e) => isDefinedAnthropicExpr(e, targetScopes),
  );

  const isAnthropicMaybeNonCallable = (expr, targetScopes = scopes) => {
    const idxSnap = lookupIndexedOrigin(targetScopes, expr, callReturnOrigins);
    if (idxSnap) return Boolean(idxSnap.maybeNonCallable);
    return isMaybeNonCallableExpr(
      expr,
      (n) => lookupMaybeNonCallable(targetScopes, n),
      (n) => lookupMaybeUndefined(targetScopes, n),
      (callee) => isStripThinkingBlocksCallee(callee, targetScopes),
    );
  };

  const makeAnthropicSnapIn = (arg, targetScopes) => ({
    expr: arg,
    isRawResp: isRawResponseExpr(arg, targetScopes, hasAnthropicSignal, callReturnOrigins),
    isRawContent: isRawContentExpr(arg, targetScopes, hasAnthropicSignal, callReturnOrigins),
    maybeUndefined: isAnthropicMaybeUndefined(arg, targetScopes),
    maybeNonCallable: isAnthropicMaybeNonCallable(arg, targetScopes),
    fns: resolveFnNodes(arg, targetScopes, callReturnFns, callReturnOrigins),
    indexed: resolveIndexedListExpr(
      arg,
      (el) => makeAnthropicSnapIn(el, targetScopes),
      (n) => lookupIndexedList(targetScopes, n),
      callReturnOrigins,
      targetScopes,
    ),
    props: collectObjectPropSnaps(arg, (el) => makeAnthropicSnapIn(el, targetScopes), targetScopes, callReturnOrigins),
    arrayRefs: resolveExprArrayRefs(targetScopes, arg, callReturnOrigins),
    objRefs: resolveExprObjRefs(targetScopes, arg, callReturnOrigins),
  });

  const makeAnthropicSnap = (arg) => makeAnthropicSnapIn(arg, scopes);

  const resolveAnthropicInitIndexed = (init) => resolveIndexedListExpr(
    init,
    makeAnthropicSnap,
    (n) => lookupIndexedList(scopes, n),
    callReturnOrigins,
    scopes,
  );

  const makeAnthropicCallArgSnap = (arg) => makeAnthropicSnap(arg);

  const assignArrayRest = (arg, tail, assignRecurse) => {
    if (!tail.length) return;
    if (arg?.type === 'Identifier') findBindingScope(scopes, arg.name).indexedOrigins.set(arg.name, tail);
    else if (arg?.type === 'ArrayPattern') assignRecurse(arg, tail);
  };

  const assignAnthropicIdentifierTarget = (target, snap, ownerLookup = (n) => findBindingScope(scopes, n)) => {
    const owner = ownerLookup(target.name);
    if (snap.isRawResp) owner.rawResponses.set(target.name, true);
    if (snap.isRawContent) owner.rawContentArrays.set(target.name, true);
    if (snap.fns?.length) addLocalFns(owner, target.name, snap.fns);
    if (snap.indexed?.length) owner.indexedOrigins.set(target.name, snap.indexed.slice());
    if (snap.arrayRefs?.size) owner.arrayRefs.set(target.name, new Set(snap.arrayRefs));
    if (snap.objRefs?.size) owner.objRefs.set(target.name, new Set(snap.objRefs));
    if (snap.props?.size) owner.propOrigins.set(target.name, cloneSinglePropMap(snap.props));
  };

  const applyAnthropicObjPatternFromProps = (pattern, rawPropMap, ownerLookup, fixedScope = null, recvSnap = null) => {
    const fixedIdx = fixedScope ? scopes.indexOf(fixedScope) : -1;
    const propMap = resolvePropMapGetters(
      rawPropMap,
      recvSnap || { fns: [], props: rawPropMap },
      (gs, rs) => evalAnthropicGetterEntries(gs, rs, true),
    );
    const liveFixed = fixedIdx >= 0 ? scopes[fixedIdx] : fixedScope;
    const liveOwnerLookup = fixedIdx >= 0 ? () => scopes[fixedIdx] : ownerLookup;
    applyObjectPropsToPattern(
      pattern,
      propMap,
      (restName, restMap) => liveOwnerLookup(restName).propOrigins.set(restName, restMap),
      (target, snap) => {
        if (target?.type === 'Identifier') assignAnthropicIdentifierTarget(target, snap, liveOwnerLookup);
        else if (target?.type === 'ObjectPattern') {
          if (snap.isRawResp) recordObjectPatternContent(target, liveFixed || scopes, !liveFixed, recordHit, target);
          if (snap.props?.size) applyAnthropicObjPatternFromProps(target, snap.props, liveOwnerLookup, liveFixed);
        } else if (target?.type === 'ArrayPattern') {
          if (target.elements?.[0] && snap.isRawContent) recordHit(target);
          if (snap.indexed?.length) {
            if (liveFixed) bindArrayElementsFromIndexed(target, snap.indexed, liveFixed);
            else assignArrayElementsFromIndexed(target, snap.indexed);
          }
        }
      },
    );
  };

  const assignArrayTarget = (target, snap, assignRecurse) => {
    if (target?.type === 'Identifier') {
      assignAnthropicIdentifierTarget(target, snap);
      return;
    }
    if (target?.type === 'ObjectPattern') {
      if (snap.isRawResp) recordObjectPatternContent(target, scopes, true, recordHit, target);
      if (snap.props?.size) applyAnthropicObjPatternFromProps(target, snap.props, (n) => findBindingScope(scopes, n));
    } else if (target?.type === 'ArrayPattern') {
      if (target.elements?.[0] && snap.isRawContent) recordHit(target);
      if (snap.indexed?.length) assignRecurse(target, snap.indexed);
    }
  };

  const assignArrayElementsFromIndexed = (pattern, rightIndexed) => {
    (pattern.elements || []).forEach((el, idx) => {
      if (!el) return;
      if (el.type === 'RestElement') {
        assignArrayRest(el.argument, sliceIndexedRest(rightIndexed, idx), assignArrayElementsFromIndexed);
        return;
      }
      const snap = getIndexedSnapAt(rightIndexed, idx);
      if (!snap) return;
      assignArrayTarget(el.type === 'AssignmentPattern' ? el.left : el, snap, assignArrayElementsFromIndexed);
    });
  };

  const applyDefaultIdOrigin = (owner, name, defOrigin) => {
    if (defOrigin.isRawResp) owner.rawResponses.set(name, true);
    if (defOrigin.isRawContent) owner.rawContentArrays.set(name, true);
    if (defOrigin.fns.length) addLocalFns(owner, name, defOrigin.fns);
    if (defOrigin.indexed) {
      const prev = owner.indexedOrigins.get(name) || [];
      owner.indexedOrigins.set(name, boundIndexedOrigins(mergeSnapListsByIndex(prev, defOrigin.indexed)));
    }
    if (defOrigin.props?.size) {
      const merged = mergeSinglePropMaps(owner.propOrigins.get(name), defOrigin.props);
      if (merged?.size) owner.propOrigins.set(name, merged);
    }
    if (defOrigin.objRefs?.size) {
      owner.objRefs.set(name, joinBranchObjRefs(owner.objRefs.get(name), defOrigin.objRefs));
    }
  };

  const mergeDefaultOriginIntoTarget = (target, defOrigin, scopeIdx, useOwners) => {
    if (!target) return;
    const ownerFor = useOwners ? (n) => findBindingScope(scopes, n) : () => scopes[scopeIdx];
    if (target.type === 'Identifier') { applyDefaultIdOrigin(ownerFor(target.name), target.name, defOrigin); return; }
    if (target.type === 'ObjectPattern') {
      if (defOrigin.isRawResp) recordObjectPatternContent(target, useOwners ? scopes : scopes[scopeIdx], useOwners, recordHit, target);
      if (defOrigin.props?.size) applyAnthropicObjPatternFromProps(target, defOrigin.props, ownerFor, useOwners ? null : scopes[scopeIdx]);
    } else if (target.type === 'ArrayPattern') {
      if (target.elements?.[0] && defOrigin.isRawContent) recordHit(target);
      if (defOrigin.indexed) {
        if (useOwners) assignArrayElementsFromIndexed(target, defOrigin.indexed);
        else bindArrayElementsFromIndexed(target, defOrigin.indexed, scopes[scopeIdx]);
      }
    }
  };

  let applyAnthropicPatternDefaults;

  const evalAnthropicDefaultRight = (rightNode) => {
    const before = cloneScopes(scopes);
    const rightScopes = walkInScopes(rightNode, cloneScopes(before));
    const makeRight = (arg) => makeAnthropicSnapIn(arg, rightScopes);
    const defOrigin = {
      isRawResp: isRawResponseExpr(rightNode, rightScopes, hasAnthropicSignal, callReturnOrigins),
      isRawContent: isRawContentExpr(rightNode, rightScopes, hasAnthropicSignal, callReturnOrigins),
      fns: resolveFnNodes(rightNode, rightScopes, callReturnFns, callReturnOrigins),
      indexed: resolveIndexedListExpr(rightNode, makeRight, (n) => lookupIndexedList(rightScopes, n), callReturnOrigins, rightScopes),
      props: collectObjectPropSnaps(rightNode, makeRight, rightScopes, callReturnOrigins),
      objRefs: resolveExprObjRefs(rightScopes, rightNode, callReturnOrigins),
    };
    const defSnap = makeRight(rightNode);
    scopes = joinScopes(before, rightScopes);
    return { defOrigin, defSnap };
  };

  const applyAnthropicAssignmentDefault = (node, scopeIdx, useOwners, suppliedSnap = null) => {
    const mayUseDefault = !suppliedSnap || Boolean(suppliedSnap.maybeUndefined) || Boolean(suppliedSnap.expr && isUndefinedExpr(suppliedSnap.expr));
    if (!mayUseDefault) {
      applyAnthropicPatternDefaults(node.left, scopeIdx, useOwners, suppliedSnap);
      return;
    }
    if (isPureLiteralExpr(node.right)) {
      applyAnthropicPatternDefaults(node.left, scopeIdx, useOwners, suppliedSnap || null);
      return;
    }
    const { defOrigin, defSnap } = evalAnthropicDefaultRight(node.right);
    mergeDefaultOriginIntoTarget(node.left, defOrigin, scopeIdx, useOwners);
    applyAnthropicPatternDefaults(node.left, scopeIdx, useOwners, suppliedSnap ? mergeTwoSnaps(suppliedSnap, defSnap) : defSnap);
  };

  const applyAnthropicObjPropDefault = (prop, scopeIdx, useOwners, suppliedSnap = null) => {
    if (prop.type === 'RestElement') applyAnthropicPatternDefaults(prop.argument, scopeIdx, useOwners, null);
    else if (prop.type === 'ObjectProperty') {
      if (prop.computed && prop.key) walk(prop.key);
      const key = propKeyName(prop);
      applyAnthropicPatternDefaults(prop.value, scopeIdx, useOwners, (key && suppliedSnap?.props?.get(key)) || null);
    }
  };

  applyAnthropicPatternDefaults = (pattern, scopeIdx, useOwners, suppliedSnap = null) => {
    if (!pattern || pattern.type === 'Identifier') return;
    if (pattern.type === 'AssignmentPattern') { applyAnthropicAssignmentDefault(pattern, scopeIdx, useOwners, suppliedSnap); return; }
    if (pattern.type === 'RestElement') { applyAnthropicPatternDefaults(pattern.argument, scopeIdx, useOwners, null); return; }
    if (pattern.type === 'ArrayPattern') {
      (pattern.elements || []).forEach((el, i) => {
        applyAnthropicPatternDefaults(el, scopeIdx, useOwners, el?.type === 'RestElement' ? null : getIndexedSnapAt(suppliedSnap?.indexed, i));
      });
      return;
    }
    if (pattern.type === 'ObjectPattern') {
      for (const prop of pattern.properties || []) applyAnthropicObjPropDefault(prop, scopeIdx, useOwners, suppliedSnap);
      return;
    }
    walk(pattern);
  };

  const applyDeclIdExtras = (name, targetScope, init, initFns, initIndexed, initRefs, initObjRefs, initProps) => {
    if (initFns.length) setLocalFns(targetScope, name, initFns);
    targetScope.maybeUndefined.set(name, isAnthropicMaybeUndefined(init));
    targetScope.maybeNonCallable.set(name, isAnthropicMaybeNonCallable(init));
    if (initIndexed) targetScope.indexedOrigins.set(name, initIndexed.slice());
    if (initRefs?.size) targetScope.arrayRefs.set(name, new Set(initRefs));
    if (initObjRefs?.size) targetScope.objRefs.set(name, new Set(initObjRefs));
    if (initProps?.size) targetScope.propOrigins.set(name, initProps);
  };

  const bindInitializedDecl = (decl, targetScope) => {
    const initRefs = decl.init ? resolveExprArrayRefs(scopes, decl.init, callReturnOrigins) : null;
    const initObjRefs = decl.init ? resolveExprObjRefs(scopes, decl.init, callReturnOrigins) : null;
    bindPatternClean(decl.id, targetScope);
    if (!decl.init) {
      for (const name of collectPatternIdentifiers(decl.id)) {
        targetScope.maybeUndefined.set(name, true);
        targetScope.maybeNonCallable.set(name, true);
      }
      return;
    }
    const flags = {
      isRawResp: isRawResponseExpr(decl.init, scopes, hasAnthropicSignal, callReturnOrigins),
      isRawContent: isRawContentExpr(decl.init, scopes, hasAnthropicSignal, callReturnOrigins),
      isObjFromRaw: decl.id?.type === 'ObjectPattern' && isRawResponseExpr(decl.init, scopes, hasAnthropicSignal, callReturnOrigins),
    };
    const initFns = resolveFnNodes(decl.init, scopes, callReturnFns, callReturnOrigins);
    const initIndexed = resolveAnthropicInitIndexed(decl.init);
    const initProps = collectObjectPropSnaps(decl.init, makeAnthropicSnap, scopes, callReturnOrigins);
    recordSafeHelperPatternBind(decl.id, decl.init, scopes, (n, k) => targetScope.safeHelpers.set(n, k));
    if (decl.id?.type === 'Identifier') {
      applyDeclIdExtras(decl.id.name, targetScope, decl.init, initFns, initIndexed, initRefs, initObjRefs, initProps);
    } else if (decl.id?.type === 'ArrayPattern' && initIndexed) {
      bindArrayElementsFromIndexed(decl.id, initIndexed, targetScope);
    } else if (decl.id?.type === 'ObjectPattern' && initProps?.size) {
      applyAnthropicObjPatternFromProps(decl.id, initProps, () => targetScope, targetScope);
    }
    recordRawContentBinding(decl, targetScope, flags, recordHit);
  };

  const walkVarDecl = (node) => {
    const isVar = node.kind === 'var';
    for (const decl of node.declarations) {
      if (decl.init) walk(decl.init);
      const targetScopeIdx = isVar ? findFunctionScopeIdx(scopes) : scopes.length - 1;
      const targetScope = scopes[targetScopeIdx];
      const initSnap = decl.init ? makeAnthropicSnap(decl.init) : null;
      if (decl.id?.type === 'ArrayPattern' && decl.id.elements?.[0] && isRawContentExpr(decl.init, scopes, hasAnthropicSignal, callReturnOrigins)) {
        recordHit(decl);
      }
      if (isVar && !decl.init) bindPatternIfMissing(decl.id, targetScope);
      else bindInitializedDecl(decl, targetScope);
      applyAnthropicPatternDefaults(decl.id, targetScopeIdx, false, initSnap);
      recordPossibleThrow();
    }
  };

  const applyHelperEffects = (res, depth, isDeferredAsync = false, allowTerminate = true) => {
    if (!res) return;
    if (!isDeferredAsync && res.throwOut && tryThrowStack.length) {
      const outerTop = tryThrowStack[tryThrowStack.length - 1];
      outerTop.state = joinScopes(outerTop.state, res.throwOut.slice(0, outerTop.baseLen));
    }
    if (res.normalOut) {
      const nextOuter = isDeferredAsync
        ? joinScopes(scopes.slice(0, depth), res.normalOut)
        : cloneScopes(res.normalOut);
      scopes = [...nextOuter, ...scopes.slice(depth)];
      recordPossibleThrow();
    } else if (!isDeferredAsync && allowTerminate) {
      terminated = true;
    }
  };

  const applyAnthropicDefaultExtras = (left, defProps, defIndexed, fnScope) => {
    if (left?.type === 'Identifier') {
      if (defProps?.size) {
        const merged = mergeSinglePropMaps(fnScope.propOrigins.get(left.name), defProps);
        if (merged?.size) fnScope.propOrigins.set(left.name, merged);
      }
      if (defIndexed) {
        const prev = fnScope.indexedOrigins.get(left.name) || [];
        fnScope.indexedOrigins.set(left.name, mergeSnapListsByIndex(prev, defIndexed));
      }
      return;
    }
    if (defProps?.size && left?.type === 'ObjectPattern') applyAnthropicObjPatternFromProps(left, defProps, () => fnScope, fnScope);
    if (defIndexed && left?.type === 'ArrayPattern') bindArrayElementsFromIndexed(left, defIndexed, fnScope);
  };

  const bindAnthropicDefaultParam = (param, idx, fnScope) => {
    walk(param.right);
    const defTaint = collectHelperParamTaint(param.left, param.right, idx, scopes, hasAnthropicSignal, callReturnOrigins);
    if (defTaint) applyHelperParamTaint(defTaint, fnScope, recordHit);
    if (param.left?.type === 'Identifier') {
      addLocalFns(fnScope, param.left.name, resolveFnNodes(param.right, scopes, callReturnFns, callReturnOrigins));
      if (isAnthropicMaybeUndefined(param.right)) fnScope.maybeUndefined.set(param.left.name, true);
    }
    const defProps = collectObjectPropSnaps(param.right, makeAnthropicSnap, scopes, callReturnOrigins);
    const defIndexed = resolveAnthropicInitIndexed(param.right);
    applyAnthropicDefaultExtras(param.left, defProps, defIndexed, fnScope);
    return makeAnthropicSnap(param.right);
  };

  const bindAnthropicThisClean = (fnScope) => {
    bindPatternClean({ type: 'Identifier', name: 'this' }, fnScope);
  };

  const bindAnthropicThisSnap = (fnScope, state) => {
    const { thisSnap, thisProps, thisObjRefs } = state;
    if (!thisSnap) return;
    if (thisSnap.isRawResp) fnScope.rawResponses.set('this', true);
    if (thisSnap.isRawContent) fnScope.rawContentArrays.set('this', true);
    if (thisSnap.fns?.length) addLocalFns(fnScope, 'this', thisSnap.fns);
    if (thisSnap.indexed?.length) fnScope.indexedOrigins.set('this', thisSnap.indexed.slice());
    if (thisSnap.arrayRefs?.size) fnScope.arrayRefs.set('this', new Set(thisSnap.arrayRefs));
    if (thisObjRefs?.size) fnScope.objRefs.set('this', new Set(thisObjRefs));
    if (thisProps?.size) fnScope.propOrigins.set('this', cloneSinglePropMap(thisProps));
    if (thisSnap.maybeUndefined) fnScope.maybeUndefined.set('this', true);
    if (thisSnap.maybeNonCallable) fnScope.maybeNonCallable.set('this', true);
  };

  const bindAnthropicArgumentsClean = (fnScope) => {
    bindPatternClean({ type: 'Identifier', name: 'arguments' }, fnScope);
  };

  const prepareAnthropicHelperState = (fnNode, argSnaps, captured, thisSnap = null) => {
    const paramsState = collectCallParamsState(
      fnNode.params || [],
      argSnaps,
      (target, snap, idx) => taintFromOrigins(target, idx, snap.isRawResp, snap.isRawContent),
    );
    const baseCapSig = capturedRawSignature(captured, false, false);
    const argsState = prepareHelperArgumentsState(fnNode, argSnaps);
    const { explicitProps, explicitObjRefs, capSig, includeClean, includeObjRefs } = resolveHelperCleanProps(
      paramsState, fnNode, captured, baseCapSig, capturedRawSignature, thisSnap, Boolean(argsState.argsList?.length), hasFileStripAlias,
    );
    const thisState = prepareHelperThisState(thisSnap, includeClean, includeObjRefs);
    const sig = buildCallCacheSig(
      paramsState.explicitTaints, paramsState.explicitFns, paramsState.defaultIdxs, capSig,
      paramsState.restSnaps, paramsState.explicitIndexed, paramsState.explicitUndefs,
      paramsState.explicitNonCallables, paramsState.explicitRefs, explicitProps,
      paramsState.explicitObjProps, explicitObjRefs, thisState.thisSig, argsState.argsSig,
    );
    return { paramsState, baseCapSig, explicitProps, explicitObjRefs, ...thisState, ...argsState, sig };
  };

  const bindAnthropicSlot = (slot, idx, state, fnScope, fnScopeIdx) => {
    const { paramsState, explicitProps, explicitObjRefs } = state;
    const {
      explicitTaints, explicitFns, explicitIndexed, explicitRefs,
      explicitObjProps, explicitUndefs, explicitNonCallables, defaultIdxs,
    } = paramsState;
    if (slot.restName) {
      fnScope.indexedOrigins.set(slot.restName, boundIndexedOrigins(slot.snaps));
      return;
    }
    const { param } = slot;
    bindPatternClean(param, fnScope);
    if (explicitTaints.has(idx)) applyHelperParamTaint(explicitTaints.get(idx), fnScope, recordHit);
    if (explicitFns.has(idx)) addLocalFns(fnScope, explicitFns.get(idx).name, explicitFns.get(idx).fns);
    if (explicitRefs.has(idx)) fnScope.arrayRefs.set(explicitRefs.get(idx).name, new Set(explicitRefs.get(idx).refs));
    if (explicitObjRefs?.has(idx)) fnScope.objRefs.set(explicitObjRefs.get(idx).name, new Set(explicitObjRefs.get(idx).refs));
    if (explicitProps.has(idx)) fnScope.propOrigins.set(explicitProps.get(idx).name, cloneSinglePropMap(explicitProps.get(idx).props));
    if (explicitObjProps.has(idx)) {
      applyAnthropicObjPatternFromProps(explicitObjProps.get(idx).pattern, explicitObjProps.get(idx).props, () => fnScope, fnScope);
    }
    if (explicitUndefs.has(idx)) fnScope.maybeUndefined.set(explicitUndefs.get(idx), true);
    if (explicitNonCallables.has(idx)) fnScope.maybeNonCallable.set(explicitNonCallables.get(idx), true);
    if (explicitIndexed.has(idx)) {
      const info = explicitIndexed.get(idx);
      if (info.kind === 'id') fnScope.indexedOrigins.set(info.name, info.list.slice());
      else bindArrayElementsFromIndexed(info.pattern, info.list, fnScope);
    }
    const suppliedSnap = slot.hasSnap ? slot.snap : null;
    if (defaultIdxs.includes(idx)) {
      const defSnap = bindAnthropicDefaultParam(param, idx, fnScope);
      applyAnthropicPatternDefaults(param.left, fnScopeIdx, false, suppliedSnap ? mergeTwoSnaps(suppliedSnap, defSnap) : defSnap);
    } else {
      applyAnthropicPatternDefaults(param.type === 'AssignmentPattern' ? param.left : param, fnScopeIdx, false, suppliedSnap);
    }
  };

  const bindAnthropicArgumentsSnap = (fnScope, state) => {
    bindAnthropicArgumentsClean(fnScope);
    if (state.argsList?.length) fnScope.indexedOrigins.set('arguments', state.argsList.slice());
  };

  const runAnthropicHelperPass = (fnNode, state, passCaptured, effectDepth) => {
    const fnScope = newAnthropicScope(true);
    const fnScopeIdx = passCaptured.length;
    passCaptured.push(fnScope);
    const bindCallParams = () => {
      if (fnNode.type !== 'ArrowFunctionExpression') {
        bindAnthropicThisClean(fnScope);
        bindAnthropicThisSnap(fnScope, state);
        bindAnthropicArgumentsSnap(fnScope, state);
      }
      state.paramsState.slots.forEach(
        (slot, idx) => bindAnthropicSlot(slot, idx, state, fnScope, fnScopeIdx),
      );
    };
    return runIsolatedFnBody(passCaptured, bindCallParams, fnNode.body, effectDepth);
  };

  const applyAnthropicHelperResult = (fnNode, res, effectDepth, propagateEffects, callNode, allowTerminate) => {
    if (!res) return;
    if (!fnNode.generator) {
      recordCallReturnOrigin(callReturnOrigins, callNode, res);
      recordCallReturnFns(callReturnFns, callNode, res.returnFns);
      recordCallReturnProps(callReturnOrigins, callNode, res.returnProps);
      if (res.returnsRawResp && callNode?.type && !rawObjRefs.has(callNode)) {
        rawObjRefs.set(callNode, new Set([getAstObjRefId(callNode)]));
      }
    }
    if (propagateEffects) {
      const isDeferred = propagateEffects === 'deferred'
        || Boolean(fnNode.generator || (fnNode.async && (!callNode || !awaitedCalls.has(callNode))));
      applyHelperEffects(res, effectDepth, isDeferred, allowTerminate);
    }
  };

  const handleActiveAnthropicCall = (fnNode, fullArgSnaps, captured, effectDepth, propagateEffects, callNode, activeThis) => {
    const frame = activeHelpers.get(fnNode);
    frame.sawRecursiveCall = true;
    markIncompleteAncestorHelpers(activeHelperStack, frame.stackIdx);
    frame.mergedArgs = mergeCallArgSnapLists(frame.mergedArgs, fullArgSnaps);
    if (activeThis) {
      const cleanThis = toCleanIndexedSnap(activeThis);
      frame.mergedThis = frame.mergedThis ? mergeTwoSnaps(frame.mergedThis, cleanThis) : cleanThis;
    }
    frame.mergedCaptured = joinScopes(frame.mergedCaptured, captured);
    applyAnthropicHelperResult(fnNode, frame.result, effectDepth, propagateEffects, callNode, false);
  };

  const runAnthropicFixedPoint = (fnNode, initialState, fullArgSnaps, captured, effectDepth, activeThis) => {
    const frame = {
      fnNode,
      stackIdx: activeHelperStack.length,
      mergedArgs: fullArgSnaps.map((s) => toCleanIndexedSnap(s)),
      mergedThis: activeThis ? toCleanIndexedSnap(activeThis) : null,
      mergedCaptured: cloneScopes(captured),
      result: null,
      sawRecursiveCall: false,
      usedIncompleteAncestor: false,
    };
    activeHelperStack.push(frame);
    activeHelpers.set(fnNode, frame);
    try {
      let curState = initialState;
      let curSig = initialState.sig;
      for (let pass = 0; pass < MAX_RECURSIVE_HELPER_PASSES; pass += 1) {
        frame.sawRecursiveCall = false;
        const passRes = runAnthropicHelperPass(fnNode, curState, cloneScopes(frame.mergedCaptured), effectDepth);
        const nextRes = mergeHelperResults(frame.result, passRes, joinScopes, false);
        if (pass === 0 && !frame.sawRecursiveCall) {
          frame.result = nextRes;
          break;
        }
        const nextState = prepareAnthropicHelperState(fnNode, frame.mergedArgs, frame.mergedCaptured, frame.mergedThis);
        const resSame = helperResultsEqual(frame.result, nextRes, scopesEqual, false);
        frame.result = nextRes;
        if (nextState.sig === curSig && resSame) break;
        curSig = nextState.sig;
        curState = nextState;
      }
      if (!frame.usedIncompleteAncestor) getHelperCache(checkedHelperArgs, fnNode).set(initialState.sig, frame.result);
      return frame.result;
    } finally {
      activeHelperStack.pop();
      activeHelpers.delete(fnNode);
    }
  };

  const invokeRawSdkMethodEntry = (entry, argSnaps, callNode) => {
    if (callNode && isRawSdkEntryCallValid(entry, argSnaps, hasAnthropicSignal)) {
      recordCallReturnOrigin(callReturnOrigins, callNode, { returnsRawResp: true });
      if (callNode.type) rawObjRefs.set(callNode, new Set([getAstObjRefId(callNode)]));
    }
  };

  const invokeLocalHelper = (entry, argSnaps, propagateEffects, callNode = null, thisSnap = null) => {
    const fnNode = entry.node;
    if (fnNode?.rawSdkKind) { invokeRawSdkMethodEntry(entry, argSnaps, callNode); return; }
    const fullArgSnaps = entry.boundArgs?.length ? [...entry.boundArgs, ...argSnaps] : argSnaps;
    const rawThis = fnNode.type === 'ArrowFunctionExpression' ? null : (entry.boundThis || thisSnap);
    const activeThis = (rawThis && getFnCleanPropFlags(fnNode).hasThis) ? rawThis : null;
    const { captured, effectDepth } = buildHelperCapturedScopes(entry, scopes, cloneScopes);
    if (activeHelpers.has(fnNode)) {
      handleActiveAnthropicCall(fnNode, fullArgSnaps, captured, effectDepth, propagateEffects, callNode, activeThis);
      return;
    }
    const initialState = prepareAnthropicHelperState(fnNode, fullArgSnaps, captured, activeThis);
    if (
      !propagateEffects && !callNode && !initialState.baseCapSig
      && !initialState.thisSig && !initialState.argsSig && !hasCallParamsSignal(initialState.paramsState)
    ) return;
    const fnCache = getHelperCache(checkedHelperArgs, fnNode);
    const res = fnCache.has(initialState.sig)
      ? fnCache.get(initialState.sig)
      : runAnthropicFixedPoint(fnNode, initialState, fullArgSnaps, captured, effectDepth, activeThis);
    applyAnthropicHelperResult(fnNode, res, effectDepth, propagateEffects, callNode, true);
  };

  function evalAnthropicGetterEntries(entries, recvSnap, propagateEffects) {
    if (!entries?.length) return null;
    const cbKey = {};
    for (const entry of entries) invokeLocalHelper(entry, [], propagateEffects, cbKey, recvSnap);
    const ret = callReturnOrigins.get(cbKey);
    const props = callReturnProps.get(cbKey) || null;
    const fns = callReturnFns.get(cbKey) || [];
    if (!ret && !props?.size && !fns.length) return { fns: [] };
    return {
      isRawResp: Boolean(ret?.isRawResp),
      isRawContent: Boolean(ret?.isRawContent),
      indexed: ret?.indexed || null,
      props,
      fns,
    };
  }

  const walkHelperCall = (callNode, entries, argSnaps, thisSnap = null) => {
    if (!entries.length) return;
    runMultiTargetCall(
      entries,
      cloneScopes,
      joinScopes,
      () => ({ scopes, terminated }),
      (s, t) => { scopes = s; terminated = t; },
      (entry) => invokeLocalHelper(entry, argSnaps, true, callNode, thisSnap),
    );
  };

  const invokePromiseCallbackEntries = (entries, argSnaps, callNode, recordReturn = true) => {
    for (const entry of (entries || [])) {
      invokeLocalHelper(entry, argSnaps, 'deferred', recordReturn ? callNode : null);
    }
  };

  const walkPromiseThen = (callNode, receiverSnap, argSnaps = []) => {
    if (!receiverSnap) return;
    const isThen = isNamedProp(callNode.callee, 'then');
    const isCatch = isNamedProp(callNode.callee, 'catch');
    const isFinally = isNamedProp(callNode.callee, 'finally');
    if (isFinally) {
      invokePromiseCallbackEntries(argSnaps[0]?.fns, [], callNode, false);
      return;
    }
    const recordReceiverPassthrough = () => {
      recordCallReturnOrigin(callReturnOrigins, callNode, {
        returnsRawResp: receiverSnap.isRawResp,
        returnsRawContent: receiverSnap.isRawContent,
        returnIndexed: receiverSnap.indexed,
      });
      recordCallReturnFns(callReturnFns, callNode, receiverSnap.fns);
      recordCallReturnProps(callReturnOrigins, callNode, receiverSnap.props);
    };
    if (isCatch) {
      recordReceiverPassthrough();
      invokePromiseCallbackEntries(argSnaps[0]?.fns, [], callNode, true);
      return;
    }
    if (!isThen) return;
    const onFulfilled = argSnaps[0];
    if (!onFulfilled || onFulfilled.maybeNonCallable) recordReceiverPassthrough();
    if (onFulfilled?.fns?.length) invokePromiseCallbackEntries(onFulfilled.fns, [receiverSnap], callNode, true);
    if (argSnaps[1]?.fns?.length) invokePromiseCallbackEntries(argSnaps[1].fns, [], callNode, true);
  };

  const walkFunction = (node) => {
    if (node.computed && node.key) walk(node.key);
    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      const cur = scopes[scopes.length - 1];
      bindPatternClean(node.id, cur);
      setLocalFn(cur, node.id.name, { node, depth: scopes.length });
    }
    const isolated = cloneScopes(scopes);
    const fnScope = newAnthropicScope(true);
    isolated.push(fnScope);
    const bindParams = () => {
      if (node.type !== 'ArrowFunctionExpression') {
        bindAnthropicThisClean(fnScope);
        bindAnthropicArgumentsClean(fnScope);
      }
      for (const param of (node.params || [])) {
        bindPatternClean(param, fnScope);
        walk(param);
      }
    };
    runIsolatedFnBody(isolated, bindParams, node.body);
  };

  const walkStaticBlock = (node) => {
    const savedBreaks = breakTargets;
    const savedLabel = pendingLabel;
    breakTargets = [];
    pendingLabel = null;
    const scope = newAnthropicScope(true);
    scopes.push(scope);
    try {
      hoistBlockFunctions(node.body, scope, scopes.length);
      for (const stmt of node.body || []) {
        walk(stmt);
        if (terminated) break;
      }
    } finally {
      scopes.pop();
      breakTargets = savedBreaks;
      pendingLabel = savedLabel;
    }
  };

  const walkScopeBlock = (node) => {
    const scope = newAnthropicScope();
    scopes.push(scope);
    try {
      if (node.type === 'CatchClause') {
        if (node.param) bindPatternClean(node.param, scope);
        walk(node.body);
        return;
      }
      hoistBlockFunctions(node.body, scope, scopes.length);
      for (const stmt of node.body || []) {
        walk(stmt);
        if (terminated) break;
      }
    } finally {
      scopes.pop();
    }
  };

  const logicalAssignIdentifier = (node, rightScopes) => {
    const targetScope = findBindingScope(scopes, node.left.name);
    const snap = makeAnthropicSnapIn(node.right, rightScopes);
    const rightIndexed = resolveIndexedListExpr(
      node.right,
      (a) => makeAnthropicSnapIn(a, rightScopes),
      (n) => lookupIndexedList(rightScopes, n),
      callReturnOrigins,
    );
    if (snap.isRawResp) targetScope.rawResponses.set(node.left.name, true);
    if (snap.isRawContent) targetScope.rawContentArrays.set(node.left.name, true);
    if (snap.fns.length) addLocalFns(targetScope, node.left.name, snap.fns);
    const prevUndef = Boolean(targetScope.maybeUndefined.get(node.left.name));
    const prevNonCall = Boolean(targetScope.maybeNonCallable.get(node.left.name));
    if (node.operator === '&&=') {
      targetScope.maybeUndefined.set(node.left.name, prevUndef || snap.maybeUndefined);
      targetScope.maybeNonCallable.set(node.left.name, true);
    } else if (node.operator === '??=') {
      targetScope.maybeUndefined.set(node.left.name, prevUndef && snap.maybeUndefined);
      targetScope.maybeNonCallable.set(node.left.name, prevUndef ? Boolean(snap.maybeNonCallable) : (prevNonCall || Boolean(snap.maybeNonCallable)));
    } else {
      targetScope.maybeUndefined.set(node.left.name, Boolean(snap.maybeUndefined));
      targetScope.maybeNonCallable.set(node.left.name, prevUndef ? Boolean(snap.maybeNonCallable) : (prevNonCall || Boolean(snap.maybeNonCallable)));
    }
    const rightRefs = resolveExprArrayRefs(rightScopes, node.right, callReturnOrigins);
    const rightObjRefs = resolveExprObjRefs(rightScopes, node.right, callReturnOrigins);
    const rightProps = collectObjectPropSnaps(node.right, (a) => makeAnthropicSnapIn(a, rightScopes), rightScopes, callReturnOrigins);
    mergeLogicalIdRefFields(targetScope, node.left.name, rightIndexed, rightRefs, rightObjRefs, rightProps);
  };

  const applyAnthropicPropAssign = (leftExpr, rightNode, rightScopes, isDirectEqual, preLeftObjRefs = null) => {
    if (!isMemberLike(leftExpr)) return false;
    const propName = memberPropName(leftExpr);
    if (!propName) return false;
    const fallbackName = identOrThisName(leftExpr.object);
    const targetRefs = preLeftObjRefs || resolveExprObjRefs(scopes, leftExpr.object, callReturnOrigins);
    const targets = collectAliasedObjTargets(
      scopes,
      targetRefs,
      fallbackName ? findBindingScope(scopes, fallbackName) : null,
      fallbackName,
    );
    const snap = makeAnthropicSnapIn(rightNode, rightScopes);
    for (const target of targets) {
      updatePropOriginField(target.scope, target.name, propName, snap, isDirectEqual && target.isExact);
    }
    const nested = mutateNestedObjRefsInScopes(
      scopes,
      targetRefs,
      (s, isExact) => updateSnapPropField(s, propName, snap, isDirectEqual && isExact),
    );
    return Boolean(targets.length || nested);
  };

  const updateAliasedContentProp = (leftExpr, rightNode, rightScopes, isDirectEqual, preLeftObjRefs = null) => {
    const fallbackName = identOrThisName(leftExpr.object);
    const targetRefs = preLeftObjRefs || resolveExprObjRefs(scopes, leftExpr.object, callReturnOrigins);
    const targets = collectAliasedObjTargets(
      scopes,
      targetRefs,
      fallbackName ? findBindingScope(scopes, fallbackName) : null,
      fallbackName,
    );
    const isRawContent = isRawContentExpr(rightNode, rightScopes, hasAnthropicSignal, callReturnOrigins);
    const snap = makeAnthropicSnapIn(rightNode, rightScopes);
    for (const target of targets) {
      if (isDirectEqual && target.isExact) target.scope.rawResponses.set(target.name, isRawContent);
      else if (isRawContent) target.scope.rawResponses.set(target.name, true);
      updatePropOriginField(target.scope, target.name, 'content', snap, isDirectEqual && target.isExact);
    }
    mutateNestedObjRefsInScopes(
      scopes,
      targetRefs,
      (s, isExact) => updateSnapContentProp(s, isRawContent, snap, isDirectEqual && isExact),
    );
  };

  const walkLogicalAssignment = (node) => {
    const before = cloneScopes(scopes);
    const leftElemRefs = snapshotArrayElemTargetRefs(node.left, scopes, callReturnOrigins);
    const leftObjRefs = snapshotObjPropTargetRefs(node.left, scopes, callReturnOrigins);
    const rightScopes = walkInScopes(node.right, cloneScopes(before));
    scopes = joinScopes(before, rightScopes);
    if (node.left?.type === 'Identifier') {
      logicalAssignIdentifier(node, rightScopes);
    } else if (isNamedProp(node.left, 'content')) {
      updateAliasedContentProp(node.left, node.right, rightScopes, false, leftObjRefs);
    } else if (!applyArrayElemAssign({
      leftExpr: node.left,
      ownerLookup: (n) => findBindingScope(scopes, n),
      makeSnap: () => makeAnthropicSnapIn(node.right, rightScopes),
      isDirectEqual: false,
      walkFn: walk,
      afterFn: () => {},
      scopes,
      preLeftRefs: leftElemRefs,
      callIndexedSource: callReturnOrigins,
    })) {
      applyAnthropicPropAssign(node.left, node.right, rightScopes, false, leftObjRefs);
      if (node.left) walk(node.left);
    }
    recordPossibleThrow();
  };

  const assignContentProp = (node, preLeftObjRefs = null) => {
    updateAliasedContentProp(node.left, node.right, scopes, node.operator === '=', preLeftObjRefs);
    if (node.operator === '=') walkMemberChildren(node.left, walk);
    else walk(node.left);
    recordPossibleThrow();
  };

  const assignIdentifierOrigin = (node) => {
    const rightRefs = node.operator === '='
      ? resolveExprArrayRefs(scopes, node.right, callReturnOrigins)
      : null;
    const rightObjRefs = node.operator === '='
      ? resolveExprObjRefs(scopes, node.right, callReturnOrigins)
      : null;
    const targetScope = findBindingScope(scopes, node.left.name);
    const isRawResp = isRawResponseExpr(node.right, scopes, hasAnthropicSignal, callReturnOrigins);
    const isRawContent = isRawContentExpr(node.right, scopes, hasAnthropicSignal, callReturnOrigins);
    const rightFns = resolveFnNodes(node.right, scopes, callReturnFns, callReturnOrigins);
    const rightIndexed = node.operator === '=' ? resolveAnthropicInitIndexed(node.right) : null;
    const rightProps = node.operator === '=' ? collectObjectPropSnaps(node.right, makeAnthropicSnap, scopes, callReturnOrigins) : null;
    targetScope.rawResponses.set(node.left.name, isRawResp);
    targetScope.rawContentArrays.set(node.left.name, isRawContent);
    if (node.operator === '=') {
      targetScope.indexedOrigins.set(node.left.name, rightIndexed ? rightIndexed.slice() : []);
      if (rightRefs?.size) targetScope.arrayRefs.set(node.left.name, new Set(rightRefs));
      else targetScope.arrayRefs.delete(node.left.name);
      if (rightObjRefs?.size) targetScope.objRefs.set(node.left.name, new Set(rightObjRefs));
      else targetScope.objRefs.delete(node.left.name);
      if (rightProps?.size) targetScope.propOrigins.set(node.left.name, rightProps);
      else targetScope.propOrigins.delete(node.left.name);
      targetScope.maybeUndefined.set(node.left.name, isAnthropicMaybeUndefined(node.right));
      targetScope.maybeNonCallable.set(node.left.name, isAnthropicMaybeNonCallable(node.right));
      recordSafeHelperPatternBind(node.left, node.right, scopes, (n, k) => targetScope.safeHelpers.set(n, k));
    }
    if (rightFns.length) setLocalFns(targetScope, node.left.name, rightFns);
    else if (node.operator === '=') setLocalFn(targetScope, node.left.name, null);
    recordPossibleThrow();
  };

  const assignArrayPatternOrigin = (node, rhsSnap) => {
    const rightIndexed = resolveAnthropicInitIndexed(node.right);
    if (node.left.elements?.[0] && isRawContentExpr(node.right, scopes, hasAnthropicSignal, callReturnOrigins)) recordHit(node);
    clearAssignedPattern(node.left, scopes);
    if (rightIndexed) assignArrayElementsFromIndexed(node.left, rightIndexed);
    applyAnthropicPatternDefaults(node.left, -1, true, rhsSnap);
    recordPossibleThrow();
  };

  const walkAssignWriteTarget = (node) => {
    if (node.operator === '=') walkMemberChildren(node.left, walk);
    else walk(node.left);
  };

  const assignObjectPatternOrigin = (node) => {
    const rhsSnap = node.operator === '=' ? makeAnthropicSnap(node.right) : null;
    const rightProps = collectObjectPropSnaps(node.right, makeAnthropicSnap, scopes, callReturnOrigins);
    applyObjectPatternAssign(node.left, isRawResponseExpr(node.right, scopes, hasAnthropicSignal, callReturnOrigins), scopes, recordHit, node);
    if (node.operator === '=') {
      recordSafeHelperPatternBind(node.left, node.right, scopes, (n, k) => findBindingScope(scopes, n).safeHelpers.set(n, k));
    }
    if (rightProps?.size) applyAnthropicObjPatternFromProps(node.left, rightProps, (n) => findBindingScope(scopes, n));
    applyAnthropicPatternDefaults(node.left, -1, true, rhsSnap);
    recordPossibleThrow();
  };

  const walkAssignment = (node) => {
    if (node.operator === '&&=' || node.operator === '||=' || node.operator === '??=') {
      walkLogicalAssignment(node);
      return;
    }
    const leftElemRefs = snapshotArrayElemTargetRefs(node.left, scopes, callReturnOrigins);
    const leftLenRefs = isNamedProp(node.left, 'length') ? resolveExprArrayRefs(scopes, node.left.object, callReturnOrigins) : null;
    const leftObjRefs = snapshotObjPropTargetRefs(node.left, scopes, callReturnOrigins);
    walk(node.right);
    if (node.left?.type === 'ObjectPattern') {
      assignObjectPatternOrigin(node);
      return;
    }
    if (node.left?.type === 'ArrayPattern') {
      assignArrayPatternOrigin(node, node.operator === '=' ? makeAnthropicSnap(node.right) : null);
      return;
    }
    if (isNamedProp(node.left, 'content')) {
      assignContentProp(node, leftObjRefs);
      return;
    }
    const assignCfg = {
      leftExpr: node.left,
      rightExpr: node.right,
      ownerLookup: (n) => findBindingScope(scopes, n),
      makeSnap: () => makeAnthropicSnap(node.right),
      isDirectEqual: node.operator === '=',
      walkFn: walk,
      afterFn: recordPossibleThrow,
      scopes,
      callIndexedSource: callReturnOrigins,
    };
    if (applyArrayElemAssign({ ...assignCfg, preLeftRefs: leftElemRefs })) return;
    if (applyArrayLengthAssign({ ...assignCfg, preLeftRefs: leftLenRefs })) return;
    if (applyAnthropicPropAssign(node.left, node.right, scopes, node.operator === '=', leftObjRefs)) {
      walkAssignWriteTarget(node);
      recordPossibleThrow();
      return;
    }
    if (node.left?.type !== 'Identifier') {
      if (node.left) walkAssignWriteTarget(node);
      return;
    }
    assignIdentifierOrigin(node);
  };

  const walkIf = (node) => {
    walk(node.test);
    const before = cloneScopes(scopes);
    const cons = walkWithStatus(node.consequent, cloneScopes(before));
    const alt = node.alternate ? walkWithStatus(node.alternate, cloneScopes(before)) : { scopes: before, terminated: false };
    const comb = combineBranches(cons, alt);
    scopes = comb.scopes;
    terminated = comb.terminated;
  };

  const walkLogical = (node) => {
    walk(node.left);
    const before = cloneScopes(scopes);
    const right = walkInScopes(node.right, cloneScopes(before));
    scopes = joinScopes(before, right);
  };

  const walkBreak = (node) => {
    const target = findJumpTarget(breakTargets, node.label?.name || null, false);
    if (target) target.breaks = joinOptionalScopes(target.breaks, cloneScopes(scopes.slice(0, target.baseLen)));
    terminated = true;
  };

  const walkContinue = (node) => {
    const target = findJumpTarget(breakTargets, node.label?.name || null, true);
    if (target) target.continues = joinOptionalScopes(target.continues, cloneScopes(scopes.slice(0, target.baseLen)));
    terminated = true;
  };

  const walkReturnOrThrow = (node) => {
    if (node.argument) walk(node.argument);
    if (node.type === 'ReturnStatement' && returnCollector) {
      const hadPriorReturn = Boolean(returnCollector.state);
      returnCollector.state = joinOptionalScopes(returnCollector.state, cloneScopes(scopes.slice(0, returnCollector.baseLen)));
      if (node.argument) {
        if (isRawResponseExpr(node.argument, scopes, hasAnthropicSignal, callReturnOrigins)) returnCollector.returnsRawResp = true;
        if (isRawContentExpr(node.argument, scopes, hasAnthropicSignal, callReturnOrigins)) returnCollector.returnsRawContent = true;
        const retFns = captureReturnFns(
          resolveFnNodes(node.argument, scopes, callReturnFns, callReturnOrigins),
          scopes,
          returnCollector.baseLen,
          cloneScopes,
          capturedRawSignature,
        );
        returnCollector.returnFns = mergeUniqueFnLists(returnCollector.returnFns, retFns);
        const retIdx = captureReturnIndexed(
          resolveAnthropicInitIndexed(node.argument),
          scopes,
          returnCollector.baseLen,
          cloneScopes,
          capturedRawSignature,
        );
        if (retIdx) {
          returnCollector.returnIndexed = returnCollector.returnIndexed
            ? mergeSnapListsByIndex(returnCollector.returnIndexed, retIdx)
            : retIdx;
        }
        const retProps = captureReturnPropMap(
          collectObjectPropSnaps(node.argument, makeAnthropicSnap, scopes, callReturnOrigins),
          scopes,
          returnCollector.baseLen,
          cloneScopes,
          capturedRawSignature,
        );
        if (retProps?.size) {
          returnCollector.returnProps = !hadPriorReturn && !returnCollector.returnProps
            ? cloneSinglePropMap(retProps)
            : mergeSinglePropMaps(returnCollector.returnProps, retProps);
        }
      }
    } else if (node.type === 'ThrowStatement') {
      recordPossibleThrow();
    }
    terminated = true;
  };

  const walkLabeled = (node) => {
    const labelName = node.label?.name || null;
    const isLoopOrSwitch = node.body?.type === 'DoWhileStatement' || node.body?.type === 'SwitchStatement' || LOOP_NODE_TYPES.has(node.body?.type);
    if (isLoopOrSwitch) {
      const prev = pendingLabel;
      pendingLabel = labelName;
      try { walk(node.body); } finally { pendingLabel = prev; }
      return;
    }
    const target = { kind: 'block', label: labelName, baseLen: scopes.length, breaks: null, continues: null };
    breakTargets.push(target);
    try {
      walk(node.body);
    } finally {
      breakTargets.pop();
    }
    const norm = terminated ? null : scopes;
    const merged = joinOptionalScopes(norm, target.breaks);
    if (merged) { scopes = merged; terminated = false; }
  };

  const detachOuterJumps = () => breakTargets.map((t) => {
    const snap = { target: t, breaks: t.breaks, continues: t.continues };
    t.breaks = null;
    t.continues = null;
    return snap;
  });

  const runFinalizerOnJump = (jumpScopes, targetBaseLen, finalizer, before) => {
    const padded = jumpScopes.length < before.length
      ? [...cloneScopes(jumpScopes), ...cloneScopes(before.slice(jumpScopes.length))]
      : cloneScopes(jumpScopes);
    const finRes = walkWithStatus(finalizer, padded);
    return finRes.terminated ? null : finRes.scopes.slice(0, targetBaseLen);
  };

  const applyFinalizerToOuterJumps = (snapshots, finalizer, before) => {
    const captured = snapshots.map((s) => {
      const entry = { target: s.target, newBreaks: s.target.breaks, newContinues: s.target.continues };
      s.target.breaks = s.breaks;
      s.target.continues = s.continues;
      return entry;
    });
    for (const { target, newBreaks, newContinues } of captured) {
      if (newBreaks) {
        target.breaks = joinOptionalScopes(target.breaks, runFinalizerOnJump(newBreaks, target.baseLen, finalizer, before));
      }
      if (newContinues) {
        target.continues = joinOptionalScopes(target.continues, runFinalizerOnJump(newContinues, target.baseLen, finalizer, before));
      }
    }
  };

  const newAnthropicReturnCollector = (baseLen) => ({
    baseLen,
    state: null,
    returnsRawResp: false,
    returnsRawContent: false,
    returnFns: [],
    returnIndexed: null,
    returnProps: null,
  });

  const mergeAnthropicReturnCollector = (dst, src, postRet) => {
    const hadPrior = Boolean(dst.state);
    dst.state = joinOptionalScopes(dst.state, postRet);
    if (src.returnsRawResp) dst.returnsRawResp = true;
    if (src.returnsRawContent) dst.returnsRawContent = true;
    dst.returnFns = mergeUniqueFnLists(dst.returnFns, src.returnFns);
    if (src.returnIndexed) {
      dst.returnIndexed = dst.returnIndexed
        ? mergeSnapListsByIndex(dst.returnIndexed, src.returnIndexed)
        : src.returnIndexed;
    }
    if (src.returnProps?.size) {
      dst.returnProps = !hadPrior && !dst.returnProps
        ? cloneSinglePropMap(src.returnProps)
        : mergeSinglePropMaps(dst.returnProps, src.returnProps);
    }
  };

  const applyFinalizerToReturns = (savedRet, finalizer, before) => {
    if (!savedRet) return;
    const tryRet = returnCollector;
    returnCollector = savedRet;
    if (tryRet?.state) {
      const postRet = runFinalizerOnJump(tryRet.state, savedRet.baseLen, finalizer, before);
      if (postRet) mergeAnthropicReturnCollector(savedRet, tryRet, postRet);
    }
  };

  const walkTry = (node) => {
    const before = cloneScopes(scopes);
    const outerJumps = node.finalizer ? detachOuterJumps() : null;
    const hasRetFin = Boolean(node.finalizer && returnCollector);
    const savedRet = hasRetFin ? returnCollector : null;
    if (hasRetFin) returnCollector = newAnthropicReturnCollector(savedRet.baseLen);
    const throwEntry = { baseLen: before.length, state: cloneScopes(before) };
    tryThrowStack.push(throwEntry);
    let tryRes;
    try {
      tryRes = walkWithStatus(node.block, cloneScopes(before));
    } finally {
      tryThrowStack.pop();
    }
    if (node.handler) {
      const catchIn = tryRes.terminated ? cloneScopes(throwEntry.state) : joinScopes(throwEntry.state, tryRes.scopes);
      const catchRes = walkWithStatus(node.handler, catchIn);
      const comb = combineBranches(tryRes, catchRes);
      scopes = comb.scopes;
      terminated = comb.terminated;
    } else {
      scopes = tryRes.scopes;
      terminated = tryRes.terminated;
    }
    if (!node.finalizer) {
      if (!node.handler && tryThrowStack.length) {
        const outerTop = tryThrowStack[tryThrowStack.length - 1];
        outerTop.state = joinScopes(outerTop.state, throwEntry.state.slice(0, outerTop.baseLen));
      }
      return;
    }
    applyFinalizerToOuterJumps(outerJumps, node.finalizer, before);
    if (hasRetFin) applyFinalizerToReturns(savedRet, node.finalizer, before);
    if (!node.handler && tryThrowStack.length) {
      const outerTop = tryThrowStack[tryThrowStack.length - 1];
      const throwFin = walkWithStatus(node.finalizer, cloneScopes(throwEntry.state));
      if (!throwFin.terminated) outerTop.state = joinScopes(outerTop.state, throwFin.scopes.slice(0, outerTop.baseLen));
    }
    if (!terminated) {
      const finRes = walkWithStatus(node.finalizer, scopes);
      scopes = finRes.scopes;
      terminated = finRes.terminated;
    } else {
      walkWithStatus(node.finalizer, joinScopes(throwEntry.state, scopes));
    }
  };

  const runLoopPasses = (node, hasZeroIterExit, label, zeroIterScopes = null, onNextIter = null) => {
    let loopHead = cloneScopes(scopes);
    let exitState = hasZeroIterExit ? cloneScopes(zeroIterScopes || scopes) : null;
    let converged = false;
    while (!converged) {
      const target = { kind: 'loop', label, baseLen: loopHead.length, breaks: null, continues: null };
      breakTargets.push(target);
      let bodyRes;
      try {
        bodyRes = walkWithStatus(node.body, cloneScopes(loopHead));
      } finally {
        breakTargets.pop();
      }
      exitState = joinOptionalScopes(exitState, target.breaks);
      let stepState = joinOptionalScopes(bodyRes.terminated ? null : bodyRes.scopes, target.continues);
      if (!stepState) break;
      if (node.update) stepState = walkInScopes(node.update, stepState);
      if (node.test) stepState = walkInScopes(node.test, stepState);
      exitState = joinOptionalScopes(exitState, stepState);
      const iterState = onNextIter ? onNextIter(cloneScopes(stepState)) : stepState;
      const nextHead = joinScopes(loopHead, iterState);
      if (scopesEqual(loopHead, nextHead)) converged = true;
      else loopHead = nextHead;
    }
    return exitState;
  };

  const applyForOfDeclOrigins = (id, targetScope, elemSnap) => {
    if (id?.type === 'Identifier') {
      if (elemSnap.fns.length) setLocalFns(targetScope, id.name, elemSnap.fns);
      if (elemSnap.indexed?.length) targetScope.indexedOrigins.set(id.name, elemSnap.indexed.slice());
      if (elemSnap.objRefs?.size) targetScope.objRefs.set(id.name, new Set(elemSnap.objRefs));
      if (elemSnap.props?.size) targetScope.propOrigins.set(id.name, cloneSinglePropMap(elemSnap.props));
    } else if (id?.type === 'ArrayPattern' && elemSnap.indexed?.length) {
      bindArrayElementsFromIndexed(id, elemSnap.indexed, targetScope);
    } else if (id?.type === 'ObjectPattern' && elemSnap.props?.size) {
      applyAnthropicObjPatternFromProps(id, elemSnap.props, () => targetScope, targetScope);
    }
  };

  const bindForOfVarDecl = (decl, targetScopeIdx, elemSnap) => {
    const targetScope = scopes[targetScopeIdx];
    bindPatternClean(decl.id, targetScope);
    if (decl.id?.type === 'ArrayPattern' && decl.id.elements?.[0] && elemSnap.isRawContent) recordHit(decl);
    const t = taintFromOrigins(decl.id, 0, elemSnap.isRawResp, elemSnap.isRawContent);
    if (t) applyHelperParamTaint(t, targetScope, recordHit);
    applyForOfDeclOrigins(decl.id, targetScope, elemSnap);
    applyAnthropicPatternDefaults(decl.id, targetScopeIdx, false, elemSnap);
    recordPossibleThrow();
  };

  const applyForOfExprIdOrigins = (owner, name, elemSnap) => {
    if (elemSnap.isRawResp) owner.rawResponses.set(name, true);
    if (elemSnap.isRawContent) owner.rawContentArrays.set(name, true);
    if (elemSnap.fns.length) setLocalFns(owner, name, elemSnap.fns);
    if (elemSnap.indexed?.length) owner.indexedOrigins.set(name, elemSnap.indexed.slice());
    if (elemSnap.objRefs?.size) owner.objRefs.set(name, new Set(elemSnap.objRefs));
    if (elemSnap.props?.size) owner.propOrigins.set(name, cloneSinglePropMap(elemSnap.props));
  };

  const bindForOfExprLeft = (left, elemSnap) => {
    clearAssignedPattern(left, scopes);
    if (left.type === 'Identifier') {
      applyForOfExprIdOrigins(findBindingScope(scopes, left.name), left.name, elemSnap);
    } else if (left.type === 'ArrayPattern') {
      if (left.elements?.[0] && elemSnap.isRawContent) recordHit(left);
      if (elemSnap.indexed?.length) assignArrayElementsFromIndexed(left, elemSnap.indexed);
    } else if (left.type === 'ObjectPattern') {
      if (elemSnap.isRawResp) recordObjectPatternContent(left, scopes, true, recordHit, left);
      if (elemSnap.props?.size) applyAnthropicObjPatternFromProps(left, elemSnap.props, (n) => findBindingScope(scopes, n));
    }
    applyAnthropicPatternDefaults(left, -1, true, elemSnap);
    recordPossibleThrow();
  };

  const bindForOfLeft = (left, elemSnap) => {
    if (!left) return;
    if (left.type === 'VariableDeclaration') {
      const decl = left.declarations?.[0];
      if (!decl) return;
      const targetScopeIdx = left.kind === 'var' ? findFunctionScopeIdx(scopes) : scopes.length - 1;
      bindForOfVarDecl(decl, targetScopeIdx, elemSnap);
      return;
    }
    bindForOfExprLeft(left, elemSnap);
  };

  const rebindForOfInScopes = (node, startScopes) => {
    const saved = scopes;
    const savedTerm = terminated;
    scopes = startScopes;
    terminated = false;
    try {
      const elemSnaps = collectArrayElementSnaps(
        node.right,
        makeAnthropicSnap,
        (n) => lookupIndexedList(scopes, n),
        callReturnOrigins,
        scopes,
      );
      bindForOfLeft(node.left, mergeIterableElementSnaps(elemSnaps));
      return scopes;
    } finally {
      scopes = saved;
      terminated = savedTerm;
    }
  };

  const walkLoop = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    const hasLoopScope = node.type !== 'WhileStatement';
    if (hasLoopScope) scopes.push(newAnthropicScope());
    try {
      let preBind = null;
      let onNextIter = null;
      if (node.type === 'ForOfStatement') {
        if (node.right) walk(node.right);
        preBind = cloneScopes(scopes);
        rebindForOfInScopes(node, scopes);
        onNextIter = (iterScopes) => rebindForOfInScopes(node, iterScopes);
      } else {
        for (const part of [node.init, node.right, node.left, node.test]) {
          if (part) walk(part);
        }
      }
      scopes = runLoopPasses(node, true, label, preBind, onNextIter);
      terminated = false;
    } finally {
      if (hasLoopScope) scopes.pop();
    }
  };

  const walkDoWhile = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    const exitState = runLoopPasses(node, false, label);
    if (exitState) { scopes = exitState; terminated = false; }
    else terminated = true;
  };

  const runSwitchCase = (stmts, startScopes) => {
    const savedScopes = scopes;
    const savedTerm = terminated;
    scopes = startScopes;
    terminated = false;
    try {
      for (const stmt of stmts || []) {
        walk(stmt);
        if (terminated) break;
      }
      return { scopes, terminated };
    } finally {
      scopes = savedScopes;
      terminated = savedTerm;
    }
  };

  const walkSwitch = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    walk(node.discriminant);
    const before = cloneScopes(scopes);
    const cases = node.cases || [];
    const hasDefault = cases.some((c) => !c.test);
    const switchScope = newAnthropicScope(false);
    for (const c of cases) hoistBlockFunctions(c.consequent, switchScope, before.length + 1);
    const outerLen = before.length;
    const switchBase = [...cloneScopes(before), switchScope];
    const target = { kind: 'switch', label, baseLen: outerLen, breaks: null, continues: null };
    let testState = cloneScopes(switchBase);
    const caseEntryStates = new Map();
    for (const c of cases) {
      if (!c.test) continue;
      testState = walkInScopes(c.test, cloneScopes(testState));
      caseEntryStates.set(c, cloneScopes(testState));
    }
    const afterAllTests = testState;
    let fallthrough = null;
    breakTargets.push(target);
    try {
      for (const c of cases) {
        const matchEntry = c.test ? caseEntryStates.get(c) : cloneScopes(afterAllTests);
        const start = fallthrough ? joinScopes(matchEntry, fallthrough) : matchEntry;
        const res = runSwitchCase(c.consequent, start);
        fallthrough = res.terminated ? null : res.scopes;
      }
    } finally {
      breakTargets.pop();
    }
    let merged = hasDefault ? null : afterAllTests.slice(0, outerLen);
    merged = joinOptionalScopes(merged, target.breaks);
    merged = joinOptionalScopes(merged, fallthrough ? fallthrough.slice(0, outerLen) : null);
    if (merged) { scopes = merged; terminated = false; }
    else terminated = true;
  };

  const walkClassProp = (node) => {
    if (node.computed && node.key) walk(node.key);
    if (!node.value) return;
    if (node.static) { walk(node.value); return; }
    const isolated = cloneScopes(scopes);
    isolated.push(newAnthropicScope(true));
    runIsolatedFnBody(isolated, null, node.value);
  };

  const walkAwait = (node) => {
    markAwaitedCalls(node.argument, awaitedCalls);
    visitChildren(node);
  };

  const snapshotPromiseReceiver = (callee) => {
    if (!isNamedProp(callee, 'then') && !isNamedProp(callee, 'catch') && !isNamedProp(callee, 'finally')) return null;
    const recv = callee.object;
    return {
      expr: recv,
      isRawResp: isRawResponseExpr(recv, scopes, hasAnthropicSignal, callReturnOrigins),
      isRawContent: isRawContentExpr(recv, scopes, hasAnthropicSignal, callReturnOrigins),
      fns: resolveFnNodes(recv, scopes, callReturnFns, callReturnOrigins),
      indexed: resolveAnthropicInitIndexed(recv),
      props: collectObjectPropSnaps(recv, makeAnthropicSnap, scopes, callReturnOrigins),
    };
  };

  const updateObjectAssignTarget = (target, hasRaw, mergedProps) => {
    if (target.isExact) {
      target.scope.rawResponses.set(target.name, hasRaw);
      if (mergedProps?.size) target.scope.propOrigins.set(target.name, cloneSinglePropMap(mergedProps));
      else target.scope.propOrigins.delete(target.name);
      return;
    }
    if (hasRaw) target.scope.rawResponses.set(target.name, true);
    if (mergedProps?.size) {
      const merged = mergeSinglePropMaps(target.scope.propOrigins.get(target.name), mergedProps);
      if (merged?.size) target.scope.propOrigins.set(target.name, merged);
    }
  };

  const mergeObjectAssignHasRaw = (resolvedSnaps) => {
    let hasRaw = false;
    for (const snap of resolvedSnaps) {
      if (snap.expr?.type === 'ObjectExpression') {
        hasRaw = objectExprHasRawContent(snap.expr, scopes, hasAnthropicSignal, callReturnOrigins, hasRaw);
      } else if (snap.isRawResp || snap.props?.get('content')?.isRawContent) {
        hasRaw = true;
      } else if (snap.props?.get('content')?.isCleanProp) {
        hasRaw = false;
      }
    }
    return hasRaw;
  };

  const applyObjectAssignMutation = (callNode, argSnaps) => {
    if (!isObjectAssignCallee(callNode.callee) || !argSnaps.length) return;
    const resolvedSnaps = evalAssignSourceGetters(argSnaps, (gs, rs) => evalAnthropicGetterEntries(gs, rs, true));
    const hasRaw = mergeObjectAssignHasRaw(resolvedSnaps);
    const mergedProps = mergeObjectAssignProps(resolvedSnaps);
    if (hasRaw) recordCallReturnOrigin(callReturnOrigins, callNode, { returnsRawResp: true, returnsRawContent: false });
    recordCallReturnProps(callReturnOrigins, callNode, mergedProps);
    const fallbackName = identOrThisName(argSnaps[0]?.expr);
    const targets = collectAliasedObjTargets(
      scopes,
      argSnaps[0]?.objRefs,
      fallbackName ? findBindingScope(scopes, fallbackName) : null,
      fallbackName,
    );
    for (const target of targets) updateObjectAssignTarget(target, hasRaw, mergedProps);
    const nested = mutateNestedObjRefsInScopes(
      scopes,
      argSnaps[0]?.objRefs,
      (s, isExact) => updateSnapObjectAssignAnthropic(s, hasRaw, mergedProps, isExact),
    );
    if (targets.length || nested) recordPossibleThrow();
  };

  const applyArrayPushMutation = (pushReceiver, argSnaps) => {
    if (!pushReceiver || !argSnaps.length) return;
    const sameRecv = Boolean(
      pushReceiver.refs?.size
      && setsIntersect(pushReceiver.refs, resolveExprArrayRefs(scopes, pushReceiver.obj, callReturnOrigins)),
    );
    const allowFallback = !pushReceiver.refs?.size || sameRecv;
    const targets = collectAliasedTargets(
      scopes,
      pushReceiver.refs,
      allowFallback ? pushReceiver.fallbackOwner : null,
      allowFallback ? pushReceiver.fallbackName : null,
    );
    for (const target of targets) {
      appendIndexedOrigins(
        target.scope,
        target.name,
        argSnaps,
        target.isExact && !lookupMaybeUndefined(scopes, target.name),
      );
    }
    const nested = mutateNestedArrayRefsInScopes(scopes, pushReceiver.refs, (s, isExact) => {
      const nextIdx = computePushedList(s.indexed || [], argSnaps, isExact);
      return finalizeMutatedSnap({ ...s, indexed: nextIdx.length ? nextIdx : null });
    });
    if (targets.length || nested) recordPossibleThrow();
  };

  const applyLocalFnBind = (callNode, argSnaps, targetEntries) => {
    if (!targetEntries.length) return;
    recordCallReturnFns(callReturnFns, callNode, bindLocalFnEntries(targetEntries, argSnaps.slice(1), argSnaps[0] || null));
  };

  const clearStripThinkingArrayElem = (argExpr) => {
    const elemIdx = staticArrayIndex(argExpr);
    if (elemIdx < 0 || !isMemberLike(argExpr)) return false;
    const refs = resolveExprArrayRefs(scopes, argExpr.object, callReturnOrigins);
    const fallbackName = identOrThisName(argExpr.object);
    const targets = collectAliasedTargets(
      scopes,
      refs,
      fallbackName ? findBindingScope(scopes, fallbackName) : null,
      fallbackName,
    );
    let updated = false;
    for (const target of targets) {
      if (!target.isExact) continue;
      const prev = target.scope.indexedOrigins.get(target.name);
      if (prev && elemIdx < prev.length && !prev[elemIdx]?.isTailSummary) {
        const next = prev.slice();
        next[elemIdx] = clearSnapRawResp(prev[elemIdx]);
        target.scope.indexedOrigins.set(target.name, next);
        updated = true;
      }
    }
    const nested = mutateNestedArrayRefsInScopes(scopes, refs, (s, isExact) => {
      if (!isExact || !s.indexed || elemIdx >= s.indexed.length || s.indexed[elemIdx]?.isTailSummary) return s;
      const next = s.indexed.slice();
      next[elemIdx] = clearSnapRawResp(next[elemIdx]);
      return finalizeMutatedSnap({ ...s, indexed: next });
    });
    if (updated || nested) recordPossibleThrow();
    return Boolean(updated || nested);
  };

  const clearStripThinkingObjProp = (argExpr) => {
    if (!isMemberLike(argExpr)) return;
    const propName = memberPropName(argExpr);
    if (!propName) return;
    const objRefs = resolveExprObjRefs(scopes, argExpr.object, callReturnOrigins);
    const fallbackName = identOrThisName(argExpr.object);
    const targets = collectAliasedObjTargets(
      scopes,
      objRefs,
      fallbackName ? findBindingScope(scopes, fallbackName) : null,
      fallbackName,
    );
    let updated = false;
    for (const target of targets) {
      if (!target.isExact) continue;
      const next = clearPropMapRawResp(target.scope.propOrigins.get(target.name), propName);
      if (!next) continue;
      target.scope.propOrigins.set(target.name, next);
      updated = true;
    }
    const nested = mutateNestedObjRefsInScopes(scopes, objRefs, (s, isExact) => {
      if (!isExact || !s.props?.has(propName)) return s;
      return finalizeMutatedSnap({ ...s, props: clearPropMapRawResp(s.props, propName) });
    });
    if (updated || nested) recordPossibleThrow();
  };

  const clearAliasedRawRespRefs = (argRefs, argKey) => {
    const fallbackOwner = argKey ? findBindingScope(scopes, argKey) : null;
    const targets = collectAliasedObjTargets(scopes, argRefs, fallbackOwner, argKey);
    let touched = false;
    for (const target of targets) {
      if (!target.isExact) continue;
      target.scope.rawResponses.set(target.name, false);
      updatePropOriginField(target.scope, target.name, 'content', { fns: [] }, true);
      touched = true;
    }
    if (mutateNestedObjRefsInScopes(scopes, argRefs, (s, isExact) => (isExact ? clearSnapRawResp(s) : s))) {
      touched = true;
    }
    return touched;
  };

  const applyStripThinkingMutation = (callNode, indirectKind, calleeTarget, effectiveArgSnaps) => {
    if (!isStripThinkingBlocksCallee(calleeTarget, scopes) || stripThinkingHasMutatingLaterArg(callNode, indirectKind)) return;
    const argExpr = effectiveArgSnaps[0]?.expr;
    if (!argExpr) return;
    const argKey = identOrThisName(argExpr);
    const argRefs = resolveExprObjRefs(scopes, argExpr, callReturnOrigins);
    let touched = argRefs?.size ? clearAliasedRawRespRefs(argRefs, argKey) : false;
    if (argKey) {
      const owner = findBindingScope(scopes, argKey);
      owner.rawResponses.set(argKey, false);
      updatePropOriginField(owner, argKey, 'content', { fns: [] }, true);
      touched = true;
    } else if (!clearStripThinkingArrayElem(argExpr)) {
      clearStripThinkingObjProp(argExpr);
    }
    if (touched) recordPossibleThrow();
  };

  const buildAnthropicMapOut = (method, cbRet, cbFns, cbProps) => {
    if (method === 'flatMap' && cbRet?.indexed?.length) {
      return { ...mergeIterableElementSnaps(cbRet.indexed), isTailSummary: true };
    }
    return {
      isRawResp: Boolean(cbRet?.isRawResp),
      isRawContent: Boolean(cbRet?.isRawContent),
      isTailSummary: true,
      fns: cbFns,
      indexed: cbRet?.indexed || null,
      props: cbProps || null,
    };
  };

  const recordAnthropicIterReturn = (method, callNode, elemSnap, cbKey) => {
    if (method === 'filter') {
      if (hasInterestingSnap([elemSnap])) {
        recordCallReturnOrigin(callReturnOrigins, callNode, { returnIndexed: [{ ...elemSnap, isTailSummary: true }] });
      }
      return;
    }
    if (method === 'find' || method === 'findLast') {
      recordCallReturnOrigin(callReturnOrigins, callNode, {
        returnsRawResp: elemSnap.isRawResp,
        returnsRawContent: elemSnap.isRawContent,
        returnIndexed: elemSnap.indexed,
      });
      recordCallReturnFns(callReturnFns, callNode, elemSnap.fns);
      recordCallReturnProps(callReturnOrigins, callNode, elemSnap.props);
      return;
    }
    const cbRet = callReturnOrigins.get(cbKey);
    const cbFns = callReturnFns.get(cbKey) || [];
    const cbProps = callReturnProps.get(cbKey) || null;
    if (method === 'map' || method === 'flatMap') {
      const outSnap = buildAnthropicMapOut(method, cbRet, cbFns, cbProps);
      if (hasInterestingSnap([outSnap])) recordCallReturnOrigin(callReturnOrigins, callNode, { returnIndexed: [outSnap] });
    }
  };

  const walkReduceCall = (method, callNode, rawArgSnaps, elemSnaps, isKnownEmpty) => {
    const hasInit = rawArgSnaps.length >= 2;
    const cbEntries = rawArgSnaps[0]?.fns || [];
    if (!elemSnaps.length && !hasInit && !cbEntries.length) return;
    const initSnap = hasInit ? toCleanIndexedSnap(rawArgSnaps[1]) : null;
    const elemSnap = elemSnaps.length ? toCleanIndexedSnap(mergeIterableElementSnaps(elemSnaps)) : { fns: [] };
    const arrSnap = { fns: [], indexed: elemSnaps.length ? boundIndexedOrigins(elemSnaps) : null };
    const cbKey = {};
    if (cbEntries.length && !reduceAlwaysSkipsCallback(callNode.callee.object, elemSnaps, hasInit, isKnownEmpty)) {
      const initialAcc = hasInit ? initSnap : elemSnap;
      const canRunTwice = reduceCanRunTwice(elemSnaps, hasInit);
      runReduceFixedPoint(cbEntries, initialAcc, elemSnap, arrSnap, canRunTwice, (cbArgs) => {
        for (const entry of cbEntries) invokeLocalHelper(entry, cbArgs, 'deferred', cbKey);
        const cbRet = callReturnOrigins.get(cbKey);
        return {
          isRawResp: Boolean(cbRet?.isRawResp),
          isRawContent: Boolean(cbRet?.isRawContent),
          indexed: cbRet?.indexed || null,
          props: callReturnProps.get(cbKey) || null,
          fns: callReturnFns.get(cbKey) || [],
        };
      });
      const cbRet = callReturnOrigins.get(cbKey);
      recordCallReturnOrigin(callReturnOrigins, callNode, {
        returnsRawResp: Boolean(cbRet?.isRawResp),
        returnsRawContent: Boolean(cbRet?.isRawContent),
        returnIndexed: cbRet?.indexed || null,
      });
      recordCallReturnProps(callReturnOrigins, callNode, callReturnProps.get(cbKey));
      recordCallReturnFns(callReturnFns, callNode, callReturnFns.get(cbKey) || []);
    }
    const skipSnap = reduceSkipFallbackSnap(method, elemSnaps, hasInit, initSnap);
    if (skipSnap) {
      recordCallReturnOrigin(callReturnOrigins, callNode, {
        returnsRawResp: skipSnap.isRawResp,
        returnsRawContent: skipSnap.isRawContent,
        returnIndexed: skipSnap.indexed,
      });
      recordCallReturnProps(callReturnOrigins, callNode, skipSnap.props);
      recordCallReturnFns(callReturnFns, callNode, skipSnap.fns);
    }
  };

  const walkArrayIterCall = (callNode, rawArgSnaps, iterRecv) => {
    if (!iterRecv) return;
    const { method, elems: elemSnaps, isKnownEmpty } = iterRecv;
    if (ARRAY_REDUCE_METHODS.has(method)) { walkReduceCall(method, callNode, rawArgSnaps, elemSnaps, isKnownEmpty); return; }
    const cbEntries = rawArgSnaps[0]?.fns || [];
    if (!elemSnaps.length && (isKnownEmpty || !cbEntries.length)) return;
    const elemSnap = elemSnaps.length ? toCleanIndexedSnap(mergeIterableElementSnaps(elemSnaps)) : { fns: [] };
    const arrSnap = { fns: [], indexed: elemSnaps.length ? boundIndexedOrigins(elemSnaps) : null };
    const cbThisSnap = rawArgSnaps[1] || null;
    const cbKey = {};
    for (const entry of cbEntries) invokeLocalHelper(entry, [elemSnap, { fns: [] }, arrSnap], 'deferred', cbKey, cbThisSnap);
    recordAnthropicIterReturn(method, callNode, elemSnap, cbKey);
  };

  const resolveAnthropicArrayFromElems = (argSnap) => {
    if (argSnap?.indexed?.length) return argSnap.indexed;
    const elems = collectArrayElementSnaps(argSnap?.expr, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n), callReturnOrigins, scopes);
    return elems.length
      ? elems
      : extractArrayLikeObjectElems(argSnap?.expr, makeAnthropicSnap, scopes, callReturnOrigins, argSnap?.props);
  };

  const walkAnthropicArrayFrom = (callNode, rawArgSnaps) => {
    const srcElems = resolveAnthropicArrayFromElems(rawArgSnaps[0]);
    const mapArg = rawArgSnaps[1];
    if (mapArg && !isUndefinedExpr(mapArg.expr)) {
      if (srcElems.length || !isKnownEmptyArrayLikeExpr(rawArgSnaps[0]?.expr)) {
        const elemSnap = srcElems.length
          ? toCleanIndexedSnap(mergeIterableElementSnaps(srcElems))
          : { fns: [], maybeUndefined: true };
        const cbThisSnap = rawArgSnaps[2] || null;
        const cbKey = {};
        for (const entry of (mapArg.fns || [])) invokeLocalHelper(entry, [elemSnap, { fns: [] }], 'deferred', cbKey, cbThisSnap);
        recordAnthropicIterReturn('map', callNode, elemSnap, cbKey);
      }
      if (!mapArg.maybeUndefined) return;
    }
    if (srcElems.length && hasInterestingSnap(srcElems)) {
      recordCallReturnOrigin(callReturnOrigins, callNode, {
        returnIndexed: boundIndexedOrigins(srcElems.map((s) => toCleanIndexedSnap(s))),
      });
    }
  };

  const invokeAnthropicSortComparator = (fnEntries, elems) => {
    if (!fnEntries?.length || !elems.length) return;
    const elemSnap = toCleanIndexedSnap(mergeIterableElementSnaps(elems));
    const cbKey = {};
    for (const entry of fnEntries) invokeLocalHelper(entry, [elemSnap, elemSnap], 'deferred', cbKey);
  };

  const walkArrayCopyCall = (callNode, rawArgSnaps, copyRecvElems) => {
    if (isArrayStaticCall(callNode.callee, 'from')) {
      walkAnthropicArrayFrom(callNode, rawArgSnaps);
      return;
    }
    if (isNamedProp(callNode.callee, 'toSorted')) {
      invokeAnthropicSortComparator(rawArgSnaps[0]?.fns, copyRecvElems || []);
    }
    const out = computeArrayCopyOut(callNode.callee, copyRecvElems || [], rawArgSnaps, callNode.arguments, scopes);
    if (out?.length && hasInterestingSnap(out)) {
      recordCallReturnOrigin(callReturnOrigins, callNode, { returnIndexed: out });
    }
  };

  const recordAnthropicSnapReturn = (callNode, snap) => {
    if (!snap) return;
    recordCallReturnOrigin(callReturnOrigins, callNode, {
      returnsRawResp: snap.isRawResp,
      returnsRawContent: snap.isRawContent,
      returnIndexed: snap.indexed,
    });
    recordCallReturnFns(callReturnFns, callNode, snap.fns);
    recordCallReturnProps(callReturnOrigins, callNode, snap.props);
    if (snap.objRefs?.size) rawObjRefs.set(callNode, unionRefSets(rawObjRefs.get(callNode), snap.objRefs));
  };

  const walkAnthropicArrayAtCall = (callNode, rawArgSnaps, atRecvElems, isRawAtRecv) => {
    if (isRawAtRecv && (!rawArgSnaps.length || isZeroAtArg(rawArgSnaps[0]?.expr))) recordHit(callNode);
    recordAnthropicSnapReturn(callNode, resolveArrayAtSnap(atRecvElems, rawArgSnaps));
  };

  const walkAnthropicPopShiftCall = (callNode, popShiftRecv, isRawShiftRecv = false) => {
    if (isRawShiftRecv) recordHit(callNode);
    if (!popShiftRecv) return;
    const { elems, allowFallback } = resolveReceiverPostArgElems(
      popShiftRecv, scopes, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n), callReturnOrigins,
    );
    const { popped } = computePopShiftOutcome(elems, popShiftRecv.method);
    recordAnthropicSnapReturn(callNode, popped);
    if (applyPopShiftToIndexedTargets(scopes, popShiftRecv, allowFallback)) recordPossibleThrow();
  };

  const walkAnthropicArrayTransformCall = (callNode, transformRecv, rawArgSnaps) => {
    if (!transformRecv) return;
    const { elems, allowFallback } = resolveReceiverPostArgElems(
      transformRecv, scopes, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n), callReturnOrigins,
    );
    if (transformRecv.method === 'sort') invokeAnthropicSortComparator(rawArgSnaps[0]?.fns, elems);
    if (applyArrayTransformToTargets(
      scopes,
      transformRecv,
      (prev) => computeArrayTransformNext(transformRecv.method, prev, rawArgSnaps, callNode.arguments),
      allowFallback,
    )) {
      recordPossibleThrow();
    }
    if (transformRecv.method === 'unshift') return;
    const out = transformRecv.method === 'splice'
      ? computeSpliceOutcome(elems, rawArgSnaps, callNode.arguments).removed
      : computeArrayTransformNext(transformRecv.method, elems, rawArgSnaps, callNode.arguments);
    if (out.length && hasInterestingSnap(out)) {
      recordCallReturnOrigin(callReturnOrigins, callNode, { returnIndexed: out });
    }
  };

  const walkCall = (node) => {
    walk(node.callee);
    const indirectKind = indirectCallKind(node.callee);
    const calleeTarget = indirectKind ? node.callee.object : node.callee;
    const calleeEntries = resolveFnNodes(calleeTarget, scopes, callReturnFns, callReturnOrigins);
    const isRawWithResp = isNamedProp(node.callee, 'withResponse')
      && isRawResponseExpr(node.callee.object, scopes, hasAnthropicSignal, callReturnOrigins);
    const isRawDirectCall = isRawAnthropicCall(node, hasAnthropicSignal)
      || (isNamedProp(node.callee, 'finalMessage') && isRawResponseExpr(node.callee.object, scopes, hasAnthropicSignal, callReturnOrigins));
    const preRecvSnap = !indirectKind && isMemberLike(calleeTarget) ? makeAnthropicSnap(calleeTarget.object) : null;
    const receiverSnap = snapshotPromiseReceiver(node.callee);
    const bindTargetEntries = isNamedProp(node.callee, 'bind')
      ? resolveFnNodes(node.callee.object, scopes, callReturnFns, callReturnOrigins)
      : [];
    const pushReceiver = snapshotArrayPushReceiver(node.callee, scopes, findBindingScope, callReturnOrigins);
    const popShiftRecv = snapshotArrayPopShiftReceiver(
      node.callee, scopes, findBindingScope, callReturnOrigins, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n),
    );
    const transformRecv = snapshotArrayTransformReceiver(
      node.callee, scopes, findBindingScope, callReturnOrigins, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n),
    );
    const copyRecvElems = snapshotArrayCopyElems(
      node.callee, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n), callReturnOrigins, scopes,
    );
    const isRawAtRecv = isNamedProp(node.callee, 'at') && isRawContentExpr(node.callee.object, scopes, hasAnthropicSignal, callReturnOrigins);
    const isRawShiftRecv = isNamedProp(node.callee, 'shift')
      && isRawContentExpr(node.callee.object, scopes, hasAnthropicSignal, callReturnOrigins);
    const atRecvElems = snapshotArrayAtElems(
      node.callee, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n), callReturnOrigins, scopes,
    );
    const iterRecv = snapshotArrayIterReceiver(
      node.callee, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n), callReturnOrigins, scopes,
    );
    const beforeOpt = node.type === 'OptionalCallExpression' ? cloneScopes(scopes) : null;
    const { rawArgSnaps, effectiveArgSnaps, applyThisSnap } = collectCallArgSnaps(
      node,
      indirectKind,
      walk,
      makeAnthropicCallArgSnap,
      (name) => lookupIndexedList(scopes, name),
      callReturnOrigins,
      scopes,
    );
    const callThisSnap = resolveCallThisSnap(
      calleeTarget, indirectKind, preRecvSnap, rawArgSnaps, applyThisSnap, scopes, callReturnOrigins, makeAnthropicSnap,
    );
    applyObjectAssignMutation(node, rawArgSnaps);
    if (isRawDirectCall) rawObjRefs.set(node, new Set([getAstObjRefId(node)]));
    if (isRawWithResp) {
      recordCallReturnProps(
        callReturnOrigins,
        node,
        new Map([['data', toCleanIndexedSnap({ isRawResp: true, fns: [], objRefs: new Set([getAstObjRefId(node)]) })]]),
      );
    }
    applyArrayPushMutation(pushReceiver, rawArgSnaps);
    walkAnthropicPopShiftCall(node, popShiftRecv, isRawShiftRecv);
    walkAnthropicArrayTransformCall(node, transformRecv, rawArgSnaps);
    applyLocalFnBind(node, rawArgSnaps, bindTargetEntries);
    applyStripThinkingMutation(node, indirectKind, calleeTarget, effectiveArgSnaps);
    walkHelperCall(node, calleeEntries, effectiveArgSnaps, callThisSnap);
    walkArrayIterCall(node, rawArgSnaps, iterRecv);
    walkArrayCopyCall(node, rawArgSnaps, copyRecvElems);
    walkAnthropicArrayAtCall(node, rawArgSnaps, atRecvElems, isRawAtRecv);
    const promiseSelectSnap = collectPromiseSelectSnap(
      node, makeAnthropicSnap, (n) => lookupIndexedList(scopes, n), callReturnOrigins, scopes,
    );
    if (promiseSelectSnap) recordAnthropicSnapReturn(node, promiseSelectSnap);
    walkPromiseThen(node, receiverSnap, rawArgSnaps);
    if (beforeOpt) {
      const comb = combineBranches({ scopes: beforeOpt, terminated: false }, { scopes, terminated });
      scopes = comb.scopes;
      terminated = comb.terminated;
    }
  };

  const walkObjectExpr = (node) => walkObjectExprIn(
    node,
    walk,
    makeAnthropicSnap,
    scopes,
    callReturnOrigins,
    (gs, rs) => evalAnthropicGetterEntries(gs, rs, false),
  );

  const walkMemberExpr = (node) => {
    evalOptionalMemberGetter({
      node,
      walkFn: walk,
      makeSnap: makeAnthropicSnap,
      callIndexedSource: () => callReturnOrigins,
      scopesGet: () => scopes,
      scopesSet: (s, t) => { scopes = s; terminated = t; },
      terminatedGet: () => terminated,
      cloneFn: cloneScopes,
      joinFn: joinScopes,
      evalGettersFn: evalAnthropicGetterEntries,
    });
    if (isZeroIndex(node) && isRawContentExpr(node.object, scopes, hasAnthropicSignal, callReturnOrigins)) recordHit(node);
  };

  const walkArrayExpr = (node) => {
    const snaps = walkAndCollectArgSnaps(
      node.elements,
      walk,
      makeAnthropicSnap,
      (name) => lookupIndexedList(scopes, name),
      callReturnOrigins,
      scopes,
    );
    arrayElementSnaps.set(node, snaps);
  };

  const nodeHandlers = {
    ArrayExpression: walkArrayExpr,
    ObjectExpression: walkObjectExpr,
    MemberExpression: walkMemberExpr,
    OptionalMemberExpression: walkMemberExpr,
    AwaitExpression: walkAwait,
    VariableDeclaration: walkVarDecl,
    AssignmentExpression: walkAssignment,
    IfStatement: walkIf,
    ConditionalExpression: walkIf,
    LogicalExpression: walkLogical,
    TryStatement: walkTry,
    DoWhileStatement: walkDoWhile,
    SwitchStatement: walkSwitch,
    BreakStatement: walkBreak,
    ContinueStatement: walkContinue,
    ReturnStatement: walkReturnOrThrow,
    ThrowStatement: walkReturnOrThrow,
    LabeledStatement: walkLabeled,
    StaticBlock: walkStaticBlock,
    ClassProperty: walkClassProp,
    ClassPrivateProperty: walkClassProp,
    CallExpression: walkCall,
    OptionalCallExpression: walkCall,
  };

  const walk = (node) => {
    if (!node || typeof node !== 'object' || !node.type) return;
    if (FUNC_NODE_TYPES.has(node.type)) { walkFunction(node); return; }
    if (SCOPE_BLOCK_TYPES.has(node.type)) { walkScopeBlock(node); return; }
    if (LOOP_NODE_TYPES.has(node.type)) { walkLoop(node); return; }
    if (nodeHandlers[node.type]) { nodeHandlers[node.type](node); return; }

    visitChildren(node);
    if (isZeroIndex(node) && isRawContentExpr(node.object, scopes, hasAnthropicSignal, callReturnOrigins)) recordHit(node);
  };

  for (const stmt of ast.program.body || []) {
    if (stmt?.type === 'ImportDeclaration') recordAnthropicImport(stmt, scopes[0]);
  }
  hoistBlockFunctions(ast.program.body, scopes[0], scopes.length);
  walk(ast.program);
  return hits;
}

// Strict inline check: every cron schedule call must pass an inline object
// literal `{ timezone: 'America/New_York' }` with no spreads, so options cannot
// be overridden or mutated to UTC elsewhere.
function inlineObjectHasEtTimezone(objNode) {
  if (!objNode || objNode.type !== 'ObjectExpression') return false;
  let finalTz = null;
  for (const prop of objNode.properties) {
    if (prop.type === 'SpreadElement') return false;
    if (prop.type !== 'ObjectProperty' && prop.type !== 'ObjectMethod') return false;
    const key = propKeyName(prop);
    if (prop.computed && key === null) return false;
    if (key === 'timezone') {
      finalTz = prop.type === 'ObjectProperty' ? staticStringValue(prop.value) : null;
    }
  }
  return finalTz === ET_TIMEZONE;
}

const CRON_NONE = 0;
const CRON_OBJ = 1;
const CRON_FN = 2;
const CRON_FN_1 = 4;
const CRON_FN_2 = 8;
const CRON_FN_UNSAFE = 16;
const CRON_FN_SAFE = 32;
const CRON_FN_ANY = CRON_FN | CRON_FN_1 | CRON_FN_2 | CRON_FN_UNSAFE | CRON_FN_SAFE;
const CRON_FN_CHECKABLE = CRON_FN | CRON_FN_1 | CRON_FN_2 | CRON_FN_UNSAFE;
const CRON_BIND_OFFSETS = [[CRON_FN, 0], [CRON_FN_1, 1], [CRON_FN_2, 2]];
const CRON_OFFSET_BITS = [CRON_FN, CRON_FN_1, CRON_FN_2];

function bindSingleCronOffset(offset, boundArgs, unknownSpread) {
  if (unknownSpread) return CRON_FN_UNSAFE;
  if (offset + boundArgs.length < 3) return CRON_OFFSET_BITS[offset + boundArgs.length];
  return inlineObjectHasEtTimezone(boundArgs[2 - offset]?.expr) ? CRON_FN_SAFE : CRON_FN_UNSAFE;
}

function applyCronBindArgs(baseKind, boundArgs, unknownSpread) {
  let out = baseKind & (CRON_FN_SAFE | CRON_FN_UNSAFE);
  for (const [bit, offset] of CRON_BIND_OFFSETS) {
    if (baseKind & bit) out |= bindSingleCronOffset(offset, boundArgs, unknownSpread);
  }
  return out;
}

function hasUnknownBindSpread(callArgs, boundArgs) {
  return Boolean(
    callArgs?.some((a) => a?.type === 'SpreadElement')
    && (
      callArgs[0]?.type === 'SpreadElement'
      || boundArgs.some((s) => s?.isTailSummary || s?.canInsertBefore || s?.expr?.type === 'SpreadElement')
    ),
  );
}

function cronCallViolatesEtTimezone(calleeKind, effectiveArgSnaps) {
  if (calleeKind & CRON_FN_UNSAFE) return true;
  if ((calleeKind & CRON_FN) && !inlineObjectHasEtTimezone(effectiveArgSnaps[2]?.expr)) return true;
  if ((calleeKind & CRON_FN_1) && !inlineObjectHasEtTimezone(effectiveArgSnaps[1]?.expr)) return true;
  if ((calleeKind & CRON_FN_2) && !inlineObjectHasEtTimezone(effectiveArgSnaps[0]?.expr)) return true;
  return false;
}

function newCronScope(isFnScope = false) {
  const scopeId = nextScopeId;
  nextScopeId += 1;
  return {
    scopeId,
    bindings: new Map(),
    localFns: new Map(),
    indexedOrigins: new Map(),
    arrayRefs: new Map(),
    objRefs: new Map(),
    propOrigins: new Map(),
    maybeUndefined: new Map(),
    maybeNonCallable: new Map(),
    isFnScope,
  };
}

function cloneCronScopes(stack) {
  return stack.map((s) => ({
    scopeId: s.scopeId,
    bindings: new Map(s.bindings),
    localFns: new Map(s.localFns),
    indexedOrigins: cloneIndexedMap(s.indexedOrigins),
    arrayRefs: cloneRefMap(s.arrayRefs),
    objRefs: cloneObjRefMap(s.objRefs),
    propOrigins: clonePropOriginMap(s.propOrigins),
    maybeUndefined: new Map(s.maybeUndefined),
    maybeNonCallable: new Map(s.maybeNonCallable),
    isFnScope: Boolean(s.isFnScope),
  }));
}

function mergeCronMap(dst, src) {
  for (const [k, v] of src.entries()) dst.set(k, (dst.get(k) || CRON_NONE) | v);
}

function joinCronScopes(a, b) {
  const out = cloneCronScopes(a);
  const count = Math.min(out.length, b.length);
  for (let i = 0; i < count; i += 1) {
    mergeCronMap(out[i].bindings, b[i].bindings);
    mergeScopeMaps(out[i].maybeUndefined, b[i].maybeUndefined);
    mergeScopeMaps(out[i].maybeNonCallable, b[i].maybeNonCallable);
    mergeFnMaps(out[i].localFns, b[i].localFns);
    mergeIndexedOriginMaps(out[i].indexedOrigins, b[i].indexedOrigins);
    mergeRefMaps(out[i].arrayRefs, b[i].arrayRefs);
    mergeObjRefMaps(out[i].objRefs, b[i].objRefs);
    mergePropOriginMaps(out[i].propOrigins, b[i].propOrigins);
  }
  return out;
}

function cronScopesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      !mapsEqual(a[i].bindings, b[i].bindings)
      || !mapsEqual(a[i].maybeUndefined, b[i].maybeUndefined)
      || !mapsEqual(a[i].maybeNonCallable, b[i].maybeNonCallable)
      || !fnMapsEqual(a[i].localFns, b[i].localFns)
      || !indexedOriginMapsEqual(a[i].indexedOrigins, b[i].indexedOrigins)
      || !refMapsEqual(a[i].arrayRefs, b[i].arrayRefs)
      || !objRefMapsEqual(a[i].objRefs, b[i].objRefs)
      || !propOriginMapsEqual(a[i].propOrigins, b[i].propOrigins)
    ) {
      return false;
    }
  }
  return true;
}

function lookupCronBinding(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].bindings.has(name)) return scopes[i].bindings.get(name);
  }
  return CRON_NONE;
}

function findCronOwnerScope(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].bindings.has(name) || scopes[i].localFns.has(name)) return scopes[i];
  }
  return scopes[scopes.length - 1];
}

function bindCronPatternClean(pattern, scope) {
  for (const name of collectPatternIdentifiers(pattern)) {
    scope.bindings.set(name, CRON_NONE);
    scope.indexedOrigins.set(name, []);
    scope.arrayRefs.delete(name);
    scope.objRefs.delete(name);
    scope.propOrigins.delete(name);
    scope.maybeUndefined.set(name, false);
    scope.maybeNonCallable.set(name, false);
    setLocalFn(scope, name, null);
  }
}

function bindCronPatternIfMissing(pattern, scope) {
  for (const name of collectPatternIdentifiers(pattern)) {
    if (!scope.bindings.has(name)) scope.bindings.set(name, CRON_NONE);
    if (!scope.indexedOrigins.has(name)) scope.indexedOrigins.set(name, []);
    if (!scope.maybeUndefined.has(name)) scope.maybeUndefined.set(name, true);
    if (!scope.maybeNonCallable.has(name)) scope.maybeNonCallable.set(name, true);
    if (!scope.localFns.has(name)) setLocalFn(scope, name, null);
  }
}

function hoistCronBlockFunctions(stmts, scope, depth) {
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'FunctionDeclaration' || !stmt.id?.name) continue;
    scope.bindings.set(stmt.id.name, CRON_NONE);
    scope.maybeUndefined.set(stmt.id.name, false);
    scope.maybeNonCallable.set(stmt.id.name, false);
    setLocalFn(scope, stmt.id.name, { node: stmt, depth });
  }
}

function capturedCronSignature(capturedScopes, includeClean = false, includeObjRefs = false) {
  const parts = [];
  for (let i = 0; i < capturedScopes.length; i += 1) {
    for (const [k, v] of capturedScopes[i].bindings.entries()) if (v) parts.push(`${i}:${k}=${v}`);
    for (const [k, v] of (capturedScopes[i].maybeUndefined || []).entries()) if (v) parts.push(`${i}:U:${k}`);
    for (const [k, v] of (capturedScopes[i].maybeNonCallable || []).entries()) if (v) parts.push(`${i}:N:${k}`);
    appendScopeFnAndIndexedParts(i, capturedScopes[i], parts, includeClean, includeObjRefs);
  }
  return parts.sort().join(',');
}

function cronTaintFromKind(target, idx, kind) {
  if (!target || !kind) return null;
  if (target.type === 'Identifier' || (target.type === 'ObjectPattern' && (kind & CRON_OBJ))) {
    return { idx, kind, pattern: target };
  }
  return null;
}

function collectCronParamTaint(param, arg, idx, scopes, callReturnKinds = null) {
  const target = param?.type === 'AssignmentPattern' ? param.left : param;
  return cronTaintFromKind(target, idx, evalCronKind(arg, scopes, callReturnKinds));
}

function recordCronImport(node, scope) {
  if (!CRON_MODULE_SPEC_RX.test(node.source?.value || '')) return;
  for (const s of node.specifiers) {
    if (s.type === 'ImportDefaultSpecifier' || s.type === 'ImportNamespaceSpecifier') {
      scope.bindings.set(s.local.name, CRON_OBJ);
      scope.maybeUndefined.set(s.local.name, false);
      scope.maybeNonCallable.set(s.local.name, false);
    } else if (s.type === 'ImportSpecifier' && (s.imported?.name === 'schedule' || s.imported?.value === 'schedule')) {
      scope.bindings.set(s.local.name, CRON_FN);
      scope.maybeUndefined.set(s.local.name, false);
      scope.maybeNonCallable.set(s.local.name, false);
    }
  }
}

function evalCronLogical(expr, scopes, callReturnKinds) {
  if (expr.operator === '&&') return evalCronKind(expr.right, scopes, callReturnKinds);
  if (expr.operator === '||' || expr.operator === '??') {
    return evalCronKind(expr.left, scopes, callReturnKinds) | evalCronKind(expr.right, scopes, callReturnKinds);
  }
  return CRON_NONE;
}

function spreadHasCronProp(arg, scopes, callReturnKinds, hasCron) {
  if (evalCronKind(arg, scopes, callReturnKinds) & CRON_OBJ) return true;
  const schedProp = resolveObjectPropMap(scopes, arg, callReturnKinds?.indexed)?.get('schedule');
  if (schedProp && (schedProp.kind & CRON_FN_CHECKABLE)) return true;
  if (schedProp?.isCleanProp) return false;
  return hasCron;
}

function objectExprHasCron(objExpr, scopes, callReturnKinds, initial = false) {
  let hasCron = initial;
  for (const prop of objExpr.properties || []) {
    if (prop.type === 'SpreadElement') {
      hasCron = spreadHasCronProp(prop.argument, scopes, callReturnKinds, hasCron);
    } else if (prop.type === 'ObjectProperty' && propKeyName(prop) === 'schedule') {
      hasCron = Boolean(evalCronKind(prop.value, scopes, callReturnKinds) & CRON_FN_CHECKABLE);
    } else if (prop.type === 'ObjectMethod' && propKeyName(prop) === 'schedule') {
      const getterKind = prop.kind === 'get'
        ? (callReturnKinds?.indexed?.objPropSnaps?.get(objExpr)?.get('schedule')?.kind || CRON_NONE)
        : CRON_NONE;
      hasCron = Boolean(getterKind & CRON_FN_CHECKABLE);
    }
  }
  return hasCron;
}

function evalCronCallOrAtomKind(expr, scopes, callReturnKinds) {
  if (CRON_MODULE_SPEC_RX.test(moduleSpecFromNode(expr) || '')) return CRON_OBJ;
  if (isCallLike(expr)) {
    const recorded = callReturnKinds?.get(expr);
    if (recorded) return recorded;
    if (isNamedProp(expr.callee, 'bind')) {
      const baseKind = evalCronKind(expr.callee.object, scopes, callReturnKinds);
      if (baseKind & CRON_FN_ANY) {
        const callArgs = expr.arguments || [];
        return applyCronBindArgs(
          baseKind,
          callArgs.slice(1).map((a) => ({ expr: a })),
          Boolean(callArgs.some((a) => a?.type === 'SpreadElement')),
        );
      }
    }
  }
  if (expr.type === 'ObjectExpression') return objectExprHasCron(expr, scopes, callReturnKinds) ? CRON_OBJ : CRON_NONE;
  return lookupIndexedOrigin(scopes, expr, callReturnKinds?.indexed)?.kind
    || lookupPropOrigin(scopes, expr, callReturnKinds?.indexed)?.kind
    || CRON_NONE;
}

function evalCronKind(expr, scopes, callReturnKinds = null) {
  if (!expr) return CRON_NONE;
  const atomKind = evalCronCallOrAtomKind(expr, scopes, callReturnKinds);
  if (atomKind) return atomKind;
  const step = unwrapPromiseStep(expr);
  if (step !== expr) return evalCronKind(step, scopes, callReturnKinds);
  if (expr.type === 'AssignmentExpression' && expr.operator === '=') return evalCronKind(expr.right, scopes, callReturnKinds);
  if (expr.type === 'SequenceExpression') {
    return evalCronKind(expr.expressions?.[expr.expressions.length - 1], scopes, callReturnKinds);
  }
  if (expr.type === 'ConditionalExpression') {
    return evalCronKind(expr.consequent, scopes, callReturnKinds) | evalCronKind(expr.alternate, scopes, callReturnKinds);
  }
  if (expr.type === 'LogicalExpression') return evalCronLogical(expr, scopes, callReturnKinds);
  const refKey = identOrThisName(expr);
  if (refKey) return lookupCronBinding(scopes, refKey);
  if (isNamedProp(expr, 'schedule') && (evalCronKind(expr.object, scopes, callReturnKinds) & CRON_OBJ)) return CRON_FN;
  return CRON_NONE;
}

function recordCronObjectPattern(pattern, ownerFor) {
  let extractedSchedule = false;
  let restName = null;
  for (const prop of pattern.properties || []) {
    if (prop.type === 'RestElement') {
      if (prop.argument?.type === 'Identifier') restName = prop.argument.name;
      continue;
    }
    if (prop.type !== 'ObjectProperty' || propKeyName(prop) !== 'schedule') continue;
    extractedSchedule = true;
    const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
    if (target?.type === 'Identifier') ownerFor(target.name).bindings.set(target.name, CRON_FN);
  }
  if (restName && !extractedSchedule) {
    ownerFor(restName).bindings.set(restName, CRON_OBJ);
  }
}

function recordCronBinding(id, kind, scopeOrScopes, useOwners) {
  const ownerFor = (name) => (useOwners ? findCronOwnerScope(scopeOrScopes, name) : scopeOrScopes);
  for (const name of collectPatternIdentifiers(id)) {
    ownerFor(name).bindings.set(name, CRON_NONE);
    ownerFor(name).indexedOrigins.set(name, []);
    ownerFor(name).arrayRefs.delete(name);
    ownerFor(name).objRefs.delete(name);
    ownerFor(name).propOrigins.delete(name);
    ownerFor(name).maybeUndefined.set(name, false);
    ownerFor(name).maybeNonCallable.set(name, false);
    setLocalFn(ownerFor(name), name, null);
  }
  if (!kind) return;
  if (id?.type === 'Identifier') {
    ownerFor(id.name).bindings.set(id.name, kind);
    return;
  }
  if (id?.type === 'ObjectPattern' && (kind & CRON_OBJ)) recordCronObjectPattern(id, ownerFor);
}

function checkCronTimezone(file, src, ast) {
  if (!CRON_PRECHECK_RX.test(src)) return [];
  const lines = src.split('\n');
  if (!ast) return matchLines(src, /\b(?:cron\.)?schedule\s*\(/);

  const root = newCronScope(true);
  root.bindings.set('cron', CRON_OBJ);
  root.maybeUndefined.set('cron', false);
  root.maybeNonCallable.set('cron', false);
  const checkedHelpers = new Map();
  const activeHelpers = new Map();
  const activeHelperStack = [];
  const awaitedCalls = new WeakSet();
  let callReturnKinds = new WeakMap();
  let callReturnFns = new WeakMap();
  let callReturnIndexed = new WeakMap();
  let arrayElementSnaps = new WeakMap();
  let objectPropSnaps = new WeakMap();
  let callReturnProps = new WeakMap();
  let memberReadSnaps = new Map();
  callReturnIndexed.arraySnaps = arrayElementSnaps;
  callReturnIndexed.objPropSnaps = objectPropSnaps;
  callReturnIndexed.propsMap = callReturnProps;
  callReturnIndexed.memberReadSnaps = memberReadSnaps;
  callReturnKinds.indexed = callReturnIndexed;
  let scopes = [root];
  let terminated = false;
  let breakTargets = [];
  let tryThrowStack = [];
  let returnCollector = null;
  let pendingLabel = null;
  const hits = [];
  const seenLines = new Set();

  const recordCronHit = (node) => {
    const line = node.loc?.start?.line || 1;
    if (seenLines.has(line)) return;
    seenLines.add(line);
    hits.push({ line, excerpt: lineExcerpt(lines, line) });
  };

  const recordPossibleThrow = () => {
    if (!tryThrowStack.length) return;
    const top = tryThrowStack[tryThrowStack.length - 1];
    top.state = joinCronScopes(top.state, scopes.slice(0, top.baseLen));
  };

  for (const stmt of ast.program.body || []) {
    if (stmt?.type === 'ImportDeclaration') recordCronImport(stmt, root);
  }
  hoistCronBlockFunctions(ast.program.body, root, scopes.length);

  const visitChildren = (node) => {
    for (const key of Object.keys(node)) {
      if (SKIP_AST_KEYS.has(key)) continue;
      const val = node[key];
      if (!val || typeof val !== 'object') continue;
      if (Array.isArray(val)) val.forEach((child) => walk(child));
      else if (val.type) walk(val);
    }
  };

  const walkCronWithStatus = (node, startScopes) => {
    const saved = scopes;
    const savedTerm = terminated;
    scopes = startScopes;
    terminated = false;
    try {
      walk(node);
      return { scopes, terminated };
    } finally {
      scopes = saved;
      terminated = savedTerm;
    }
  };

  const walkCronInScopes = (node, startScopes) => walkCronWithStatus(node, startScopes).scopes;

  const runIsolatedCronBody = (fnScopes, setupParams, body, captureDepth = 0) => {
    const savedScopes = scopes;
    const savedTerm = terminated;
    const savedBreaks = breakTargets;
    const savedTry = tryThrowStack;
    const savedRet = returnCollector;
    const savedLabel = pendingLabel;
    const savedKinds = callReturnKinds;
    const savedRetFns = callReturnFns;
    const savedRetIdx = callReturnIndexed;
    const savedArraySnaps = arrayElementSnaps;
    const savedObjPropSnaps = objectPropSnaps;
    const savedRetProps = callReturnProps;
    const savedReadSnaps = memberReadSnaps;
    scopes = fnScopes;
    terminated = false;
    breakTargets = [];
    tryThrowStack = captureDepth > 0
      ? [{ baseLen: captureDepth, state: cloneCronScopes(fnScopes.slice(0, captureDepth)) }]
      : [];
    returnCollector = captureDepth > 0
      ? { baseLen: captureDepth, state: null, returnKind: CRON_NONE, returnFns: [], returnIndexed: null, returnProps: null }
      : null;
    pendingLabel = null;
    callReturnKinds = new WeakMap();
    callReturnFns = new WeakMap();
    callReturnIndexed = new WeakMap();
    arrayElementSnaps = new WeakMap();
    objectPropSnaps = new WeakMap();
    callReturnProps = new WeakMap();
    memberReadSnaps = new Map();
    callReturnIndexed.arraySnaps = arrayElementSnaps;
    callReturnIndexed.objPropSnaps = objectPropSnaps;
    callReturnIndexed.propsMap = callReturnProps;
    callReturnIndexed.memberReadSnaps = memberReadSnaps;
    callReturnKinds.indexed = callReturnIndexed;
    try {
      if (setupParams) setupParams();
      walk(body);
      if (captureDepth <= 0) return null;
      if (body && body.type !== 'BlockStatement') {
        return {
          normalOut: terminated ? null : cloneCronScopes(scopes.slice(0, captureDepth)),
          throwOut: tryThrowStack[0].state,
          returnKind: terminated ? CRON_NONE : evalCronKind(body, scopes, callReturnKinds),
          returnFns: terminated ? [] : captureReturnFns(
            resolveFnNodes(body, scopes, callReturnFns, callReturnIndexed),
            scopes,
            captureDepth,
            cloneCronScopes,
            capturedCronSignature,
          ),
          returnIndexed: terminated ? null : captureReturnIndexed(
            resolveCronInitIndexed(body),
            scopes,
            captureDepth,
            cloneCronScopes,
            capturedCronSignature,
          ),
          returnProps: terminated ? null : captureReturnPropMap(
            collectObjectPropSnaps(body, makeCronSnap, scopes, callReturnIndexed),
            scopes,
            captureDepth,
            cloneCronScopes,
            capturedCronSignature,
          ),
        };
      }
      const fallthrough = terminated ? null : cloneCronScopes(scopes.slice(0, captureDepth));
      return {
        normalOut: joinOptionalScopes(returnCollector.state, fallthrough, joinCronScopes),
        throwOut: tryThrowStack[0].state,
        returnKind: returnCollector.returnKind,
        returnFns: returnCollector.returnFns,
        returnIndexed: returnCollector.returnIndexed,
        returnProps: returnCollector.returnProps,
      };
    } finally {
      scopes = savedScopes;
      terminated = savedTerm;
      breakTargets = savedBreaks;
      tryThrowStack = savedTry;
      returnCollector = savedRet;
      pendingLabel = savedLabel;
      callReturnKinds = savedKinds;
      callReturnFns = savedRetFns;
      callReturnIndexed = savedRetIdx;
      arrayElementSnaps = savedArraySnaps;
      objectPropSnaps = savedObjPropSnaps;
      callReturnProps = savedRetProps;
      memberReadSnaps = savedReadSnaps;
    }
  };

  const bindCronThisClean = (fnScope) => {
    bindCronPatternClean({ type: 'Identifier', name: 'this' }, fnScope);
  };

  const bindCronThisSnap = (fnScope, state) => {
    const { thisSnap, thisProps, thisObjRefs } = state;
    if (!thisSnap) return;
    if (thisSnap.kind) fnScope.bindings.set('this', thisSnap.kind);
    if (thisSnap.fns?.length) addLocalFns(fnScope, 'this', thisSnap.fns);
    if (thisSnap.indexed?.length) fnScope.indexedOrigins.set('this', thisSnap.indexed.slice());
    if (thisSnap.arrayRefs?.size) fnScope.arrayRefs.set('this', new Set(thisSnap.arrayRefs));
    if (thisObjRefs?.size) fnScope.objRefs.set('this', new Set(thisObjRefs));
    if (thisProps?.size) fnScope.propOrigins.set('this', cloneSinglePropMap(thisProps));
    if (thisSnap.maybeUndefined) fnScope.maybeUndefined.set('this', true);
    if (thisSnap.maybeNonCallable) fnScope.maybeNonCallable.set('this', true);
  };

  const bindCronArgumentsClean = (fnScope) => {
    bindCronPatternClean({ type: 'Identifier', name: 'arguments' }, fnScope);
  };

  const walkCronFunction = (node) => {
    if (node.computed && node.key) walk(node.key);
    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      const cur = scopes[scopes.length - 1];
      cur.bindings.set(node.id.name, CRON_NONE);
      cur.maybeUndefined.set(node.id.name, false);
      cur.maybeNonCallable.set(node.id.name, false);
      setLocalFn(cur, node.id.name, { node, depth: scopes.length });
    }
    const isolated = cloneCronScopes(scopes);
    const fnScope = newCronScope(true);
    isolated.push(fnScope);
    const bindParams = () => {
      if (node.type !== 'ArrowFunctionExpression') {
        bindCronThisClean(fnScope);
        bindCronArgumentsClean(fnScope);
      }
      for (const param of (node.params || [])) {
        bindCronPatternClean(param, fnScope);
        walk(param);
      }
    };
    runIsolatedCronBody(isolated, bindParams, node.body);
  };

  const walkCronClassProp = (node) => {
    if (node.computed && node.key) walk(node.key);
    if (!node.value) return;
    if (node.static) { walk(node.value); return; }
    const isolated = cloneCronScopes(scopes);
    isolated.push(newCronScope(true));
    runIsolatedCronBody(isolated, null, node.value);
  };

  const walkCronStaticBlock = (node) => {
    const savedBreaks = breakTargets;
    const savedLabel = pendingLabel;
    breakTargets = [];
    pendingLabel = null;
    const scope = newCronScope(true);
    scopes.push(scope);
    try {
      hoistCronBlockFunctions(node.body, scope, scopes.length);
      for (const stmt of node.body || []) {
        walk(stmt);
        if (terminated) break;
      }
    } finally {
      scopes.pop();
      breakTargets = savedBreaks;
      pendingLabel = savedLabel;
    }
  };

  const walkCronIf = (node) => {
    walk(node.test);
    const before = cloneCronScopes(scopes);
    const cons = walkCronWithStatus(node.consequent, cloneCronScopes(before));
    const alt = node.alternate ? walkCronWithStatus(node.alternate, cloneCronScopes(before)) : { scopes: before, terminated: false };
    const comb = combineBranches(cons, alt, joinCronScopes);
    scopes = comb.scopes;
    terminated = comb.terminated;
  };

  const walkCronBlock = (node) => {
    const scope = newCronScope(false);
    scopes.push(scope);
    try {
      if (node.type === 'CatchClause') {
        if (node.param) bindCronPatternClean(node.param, scope);
        walk(node.body);
        return;
      }
      hoistCronBlockFunctions(node.body, scope, scopes.length);
      for (const stmt of node.body || []) {
        walk(stmt);
        if (terminated) break;
      }
    } finally {
      scopes.pop();
    }
  };

  const isCronMaybeUndefined = (expr, targetScopes = scopes) => isMaybeUndefinedExpr(
    expr,
    (n) => lookupMaybeUndefined(targetScopes, n),
    (e) => Boolean(evalCronKind(e, targetScopes, callReturnKinds)),
  );

  const isCronMaybeNonCallable = (expr, targetScopes = scopes) => {
    const idxSnap = lookupIndexedOrigin(targetScopes, expr, callReturnIndexed);
    if (idxSnap) return Boolean(idxSnap.maybeNonCallable);
    return isMaybeNonCallableExpr(
      expr,
      (n) => lookupMaybeNonCallable(targetScopes, n),
      (n) => lookupMaybeUndefined(targetScopes, n),
      (e) => Boolean(evalCronKind(e, targetScopes, callReturnKinds) & CRON_FN_ANY),
    );
  };

  const makeCronSnapIn = (arg, targetScopes) => ({
    expr: arg,
    kind: evalCronKind(arg, targetScopes, callReturnKinds),
    maybeUndefined: isCronMaybeUndefined(arg, targetScopes),
    maybeNonCallable: isCronMaybeNonCallable(arg, targetScopes),
    fns: resolveFnNodes(arg, targetScopes, callReturnFns, callReturnIndexed),
    indexed: resolveIndexedListExpr(
      arg,
      (el) => makeCronSnapIn(el, targetScopes),
      (n) => lookupIndexedList(targetScopes, n),
      callReturnIndexed,
      targetScopes,
    ),
    props: collectObjectPropSnaps(arg, (el) => makeCronSnapIn(el, targetScopes), targetScopes, callReturnIndexed),
    arrayRefs: resolveExprArrayRefs(targetScopes, arg, callReturnIndexed),
    objRefs: resolveExprObjRefs(targetScopes, arg, callReturnIndexed),
  });

  const makeCronSnap = (arg) => makeCronSnapIn(arg, scopes);

  const resolveCronInitIndexed = (init) => resolveIndexedListExpr(
    init,
    makeCronSnap,
    (n) => lookupIndexedList(scopes, n),
    callReturnIndexed,
    scopes,
  );

  const makeCronCallArgSnap = (arg) => makeCronSnap(arg);

  const bindCronArrayFromIndexed = (pattern, initIndexed, targetScope) => {
    pattern.elements?.forEach((el, idx) => {
      if (!el) return;
      if (el.type === 'RestElement') {
        const tail = sliceIndexedRest(initIndexed, idx);
        if (el.argument?.type === 'Identifier' && tail.length) targetScope.indexedOrigins.set(el.argument.name, tail);
        else if (el.argument?.type === 'ArrayPattern' && tail.length) bindCronArrayFromIndexed(el.argument, tail, targetScope);
        return;
      }
      const snap = getIndexedSnapAt(initIndexed, idx);
      if (!snap) return;
      const target = el.type === 'AssignmentPattern' ? el.left : el;
      const t = cronTaintFromKind(target, idx, snap.kind);
      if (t) recordCronBinding(t.pattern, t.kind, targetScope, false);
      applySnapExtrasToScope(el, target, snap, targetScope, bindCronArrayFromIndexed);
    });
  };

  const assignCronArrayRest = (arg, tail, assignRecurse) => {
    if (!tail.length) return;
    if (arg?.type === 'Identifier') findCronOwnerScope(scopes, arg.name).indexedOrigins.set(arg.name, tail);
    else if (arg?.type === 'ArrayPattern') assignRecurse(arg, tail);
  };

  const assignCronIdentifierTarget = (target, snap, ownerLookup = (n) => findCronOwnerScope(scopes, n)) => {
    const owner = ownerLookup(target.name);
    if (snap.kind) owner.bindings.set(target.name, (owner.bindings.get(target.name) || CRON_NONE) | snap.kind);
    if (snap.fns?.length) addLocalFns(owner, target.name, snap.fns);
    if (snap.indexed?.length) owner.indexedOrigins.set(target.name, snap.indexed.slice());
    if (snap.arrayRefs?.size) owner.arrayRefs.set(target.name, new Set(snap.arrayRefs));
    if (snap.objRefs?.size) owner.objRefs.set(target.name, new Set(snap.objRefs));
    if (snap.props?.size) owner.propOrigins.set(target.name, cloneSinglePropMap(snap.props));
  };

  let assignCronArrayFromIndexed;

  const applyCronObjPatternFromProps = (pattern, rawPropMap, ownerLookup, fixedScope = null, recvSnap = null) => {
    const fixedIdx = fixedScope ? scopes.indexOf(fixedScope) : -1;
    const propMap = resolvePropMapGetters(
      rawPropMap,
      recvSnap || { fns: [], props: rawPropMap },
      (gs, rs) => evalCronGetterEntries(gs, rs, true),
    );
    const liveFixed = fixedIdx >= 0 ? scopes[fixedIdx] : fixedScope;
    const liveOwnerLookup = fixedIdx >= 0 ? () => scopes[fixedIdx] : ownerLookup;
    applyObjectPropsToPattern(
      pattern,
      propMap,
      (restName, restMap) => liveOwnerLookup(restName).propOrigins.set(restName, restMap),
      (target, snap) => {
        if (target?.type === 'Identifier') assignCronIdentifierTarget(target, snap, liveOwnerLookup);
        else if (target?.type === 'ObjectPattern' && snap.props?.size) {
          applyCronObjPatternFromProps(target, snap.props, liveOwnerLookup, liveFixed);
        } else if (target?.type === 'ArrayPattern' && snap.indexed?.length) {
          if (liveFixed) bindCronArrayFromIndexed(target, snap.indexed, liveFixed);
          else assignCronArrayFromIndexed(target, snap.indexed);
        }
      },
    );
  };

  const assignCronArrayTarget = (target, snap, assignRecurse) => {
    if (target?.type === 'Identifier') {
      assignCronIdentifierTarget(target, snap);
      return;
    }
    if (target?.type === 'ObjectPattern') {
      if (snap.kind & CRON_OBJ) recordCronObjectPattern(target, (name) => findCronOwnerScope(scopes, name));
      if (snap.props?.size) applyCronObjPatternFromProps(target, snap.props, (name) => findCronOwnerScope(scopes, name));
    } else if (target?.type === 'ArrayPattern' && snap.indexed?.length) {
      assignRecurse(target, snap.indexed);
    }
  };

  assignCronArrayFromIndexed = (pattern, rightIndexed) => {
    (pattern.elements || []).forEach((el, idx) => {
      if (!el) return;
      if (el.type === 'RestElement') {
        assignCronArrayRest(el.argument, sliceIndexedRest(rightIndexed, idx), assignCronArrayFromIndexed);
        return;
      }
      const snap = getIndexedSnapAt(rightIndexed, idx);
      if (!snap) return;
      assignCronArrayTarget(el.type === 'AssignmentPattern' ? el.left : el, snap, assignCronArrayFromIndexed);
    });
  };

  const applyCronDefaultIdOrigin = (owner, name, defOrigin) => {
    if (defOrigin.kind) owner.bindings.set(name, (owner.bindings.get(name) || CRON_NONE) | defOrigin.kind);
    if (defOrigin.fns.length) addLocalFns(owner, name, defOrigin.fns);
    if (defOrigin.indexed) {
      const prev = owner.indexedOrigins.get(name) || [];
      owner.indexedOrigins.set(name, boundIndexedOrigins(mergeSnapListsByIndex(prev, defOrigin.indexed)));
    }
    if (defOrigin.props?.size) {
      const merged = mergeSinglePropMaps(owner.propOrigins.get(name), defOrigin.props);
      if (merged?.size) owner.propOrigins.set(name, merged);
    }
    if (defOrigin.objRefs?.size) owner.objRefs.set(name, joinBranchObjRefs(owner.objRefs.get(name), defOrigin.objRefs));
  };

  const mergeCronDefaultIntoTarget = (target, defOrigin, scopeIdx, useOwners) => {
    if (!target) return;
    const ownerFor = (n) => (useOwners ? findCronOwnerScope(scopes, n) : scopes[scopeIdx]);
    if (target.type === 'Identifier') { applyCronDefaultIdOrigin(ownerFor(target.name), target.name, defOrigin); return; }
    if (target.type === 'ObjectPattern') {
      if (defOrigin.kind & CRON_OBJ) recordCronObjectPattern(target, ownerFor);
      if (defOrigin.props?.size) applyCronObjPatternFromProps(target, defOrigin.props, ownerFor, useOwners ? null : scopes[scopeIdx]);
    } else if (target.type === 'ArrayPattern' && defOrigin.indexed) {
      if (useOwners) assignCronArrayFromIndexed(target, defOrigin.indexed);
      else bindCronArrayFromIndexed(target, defOrigin.indexed, scopes[scopeIdx]);
    }
  };

  let applyCronPatternDefaults;

  const evalCronDefaultRight = (rightNode) => {
    const before = cloneCronScopes(scopes);
    const rightScopes = walkCronInScopes(rightNode, cloneCronScopes(before));
    const makeRight = (arg) => makeCronSnapIn(arg, rightScopes);
    const defOrigin = {
      kind: evalCronKind(rightNode, rightScopes, callReturnKinds),
      fns: resolveFnNodes(rightNode, rightScopes, callReturnFns, callReturnIndexed),
      indexed: resolveIndexedListExpr(rightNode, makeRight, (n) => lookupIndexedList(rightScopes, n), callReturnIndexed, rightScopes),
      props: collectObjectPropSnaps(rightNode, makeRight, rightScopes, callReturnIndexed),
      objRefs: resolveExprObjRefs(rightScopes, rightNode, callReturnIndexed),
    };
    const defSnap = makeRight(rightNode);
    scopes = joinCronScopes(before, rightScopes);
    return { defOrigin, defSnap };
  };

  const applyCronAssignmentDefault = (node, scopeIdx, useOwners, suppliedSnap = null) => {
    const mayUseDefault = !suppliedSnap || Boolean(suppliedSnap.maybeUndefined) || Boolean(suppliedSnap.expr && isUndefinedExpr(suppliedSnap.expr));
    if (!mayUseDefault) {
      applyCronPatternDefaults(node.left, scopeIdx, useOwners, suppliedSnap);
      return;
    }
    if (isPureLiteralExpr(node.right)) {
      applyCronPatternDefaults(node.left, scopeIdx, useOwners, suppliedSnap || null);
      return;
    }
    const { defOrigin, defSnap } = evalCronDefaultRight(node.right);
    mergeCronDefaultIntoTarget(node.left, defOrigin, scopeIdx, useOwners);
    applyCronPatternDefaults(node.left, scopeIdx, useOwners, suppliedSnap ? mergeTwoSnaps(suppliedSnap, defSnap) : defSnap);
  };

  const applyCronObjPropDefault = (prop, scopeIdx, useOwners, suppliedSnap = null) => {
    if (prop.type === 'RestElement') applyCronPatternDefaults(prop.argument, scopeIdx, useOwners, null);
    else if (prop.type === 'ObjectProperty') {
      if (prop.computed && prop.key) walk(prop.key);
      const key = propKeyName(prop);
      applyCronPatternDefaults(prop.value, scopeIdx, useOwners, (key && suppliedSnap?.props?.get(key)) || null);
    }
  };

  applyCronPatternDefaults = (pattern, scopeIdx, useOwners, suppliedSnap = null) => {
    if (!pattern || pattern.type === 'Identifier') return;
    if (pattern.type === 'AssignmentPattern') { applyCronAssignmentDefault(pattern, scopeIdx, useOwners, suppliedSnap); return; }
    if (pattern.type === 'RestElement') { applyCronPatternDefaults(pattern.argument, scopeIdx, useOwners, null); return; }
    if (pattern.type === 'ArrayPattern') {
      (pattern.elements || []).forEach((el, i) => {
        applyCronPatternDefaults(el, scopeIdx, useOwners, el?.type === 'RestElement' ? null : getIndexedSnapAt(suppliedSnap?.indexed, i));
      });
      return;
    }
    if (pattern.type === 'ObjectPattern') {
      for (const prop of pattern.properties || []) applyCronObjPropDefault(prop, scopeIdx, useOwners, suppliedSnap);
      return;
    }
    walk(pattern);
  };

  const bindCronInitializedDecl = (decl, targetScope) => {
    if (!decl.init) {
      bindCronPatternClean(decl.id, targetScope);
      for (const name of collectPatternIdentifiers(decl.id)) {
        targetScope.maybeUndefined.set(name, true);
        targetScope.maybeNonCallable.set(name, true);
      }
      return;
    }
    const initRefs = resolveExprArrayRefs(scopes, decl.init, callReturnIndexed);
    const initObjRefs = resolveExprObjRefs(scopes, decl.init, callReturnIndexed);
    const initFns = resolveFnNodes(decl.init, scopes, callReturnFns, callReturnIndexed);
    const initIndexed = resolveCronInitIndexed(decl.init);
    const initProps = collectObjectPropSnaps(decl.init, makeCronSnap, scopes, callReturnIndexed);
    recordCronBinding(decl.id, evalCronKind(decl.init, scopes, callReturnKinds), targetScope, false);
    if (decl.id?.type === 'Identifier') {
      if (initFns.length) setLocalFns(targetScope, decl.id.name, initFns);
      targetScope.maybeUndefined.set(decl.id.name, isCronMaybeUndefined(decl.init));
      targetScope.maybeNonCallable.set(decl.id.name, isCronMaybeNonCallable(decl.init));
      if (initIndexed) targetScope.indexedOrigins.set(decl.id.name, initIndexed.slice());
      if (initRefs?.size) targetScope.arrayRefs.set(decl.id.name, new Set(initRefs));
      if (initObjRefs?.size) targetScope.objRefs.set(decl.id.name, new Set(initObjRefs));
      if (initProps?.size) targetScope.propOrigins.set(decl.id.name, initProps);
    } else if (decl.id?.type === 'ArrayPattern' && initIndexed) {
      bindCronArrayFromIndexed(decl.id, initIndexed, targetScope);
    } else if (decl.id?.type === 'ObjectPattern' && initProps?.size) {
      applyCronObjPatternFromProps(decl.id, initProps, () => targetScope, targetScope);
    }
  };

  const walkCronVarDecl = (node) => {
    const isVar = node.kind === 'var';
    for (const decl of node.declarations) {
      if (decl.init) walk(decl.init);
      const targetScopeIdx = isVar ? findFunctionScopeIdx(scopes) : scopes.length - 1;
      const targetScope = scopes[targetScopeIdx];
      const initSnap = decl.init ? makeCronSnap(decl.init) : null;
      if (isVar && !decl.init) bindCronPatternIfMissing(decl.id, targetScope);
      else bindCronInitializedDecl(decl, targetScope);
      applyCronPatternDefaults(decl.id, targetScopeIdx, false, initSnap);
      recordPossibleThrow();
    }
  };

  const walkCronLogical = (node) => {
    walk(node.left);
    const before = cloneCronScopes(scopes);
    const right = walkCronInScopes(node.right, cloneCronScopes(before));
    scopes = joinCronScopes(before, right);
  };

  const walkCronBreak = (node) => {
    const target = findJumpTarget(breakTargets, node.label?.name || null, false);
    if (target) target.breaks = joinOptionalScopes(target.breaks, cloneCronScopes(scopes.slice(0, target.baseLen)), joinCronScopes);
    terminated = true;
  };

  const walkCronContinue = (node) => {
    const target = findJumpTarget(breakTargets, node.label?.name || null, true);
    if (target) target.continues = joinOptionalScopes(target.continues, cloneCronScopes(scopes.slice(0, target.baseLen)), joinCronScopes);
    terminated = true;
  };

  const walkCronReturnOrThrow = (node) => {
    if (node.argument) walk(node.argument);
    if (node.type === 'ReturnStatement' && returnCollector) {
      const hadPriorReturn = Boolean(returnCollector.state);
      returnCollector.state = joinOptionalScopes(returnCollector.state, cloneCronScopes(scopes.slice(0, returnCollector.baseLen)), joinCronScopes);
      if (node.argument) {
        returnCollector.returnKind |= evalCronKind(node.argument, scopes, callReturnKinds);
        const retFns = captureReturnFns(
          resolveFnNodes(node.argument, scopes, callReturnFns, callReturnIndexed),
          scopes,
          returnCollector.baseLen,
          cloneCronScopes,
          capturedCronSignature,
        );
        returnCollector.returnFns = mergeUniqueFnLists(returnCollector.returnFns, retFns);
        const retIdx = captureReturnIndexed(
          resolveCronInitIndexed(node.argument),
          scopes,
          returnCollector.baseLen,
          cloneCronScopes,
          capturedCronSignature,
        );
        if (retIdx) {
          returnCollector.returnIndexed = returnCollector.returnIndexed
            ? mergeSnapListsByIndex(returnCollector.returnIndexed, retIdx)
            : retIdx;
        }
        const retProps = captureReturnPropMap(
          collectObjectPropSnaps(node.argument, makeCronSnap, scopes, callReturnIndexed),
          scopes,
          returnCollector.baseLen,
          cloneCronScopes,
          capturedCronSignature,
        );
        if (retProps?.size) {
          returnCollector.returnProps = !hadPriorReturn && !returnCollector.returnProps
            ? cloneSinglePropMap(retProps)
            : mergeSinglePropMaps(returnCollector.returnProps, retProps);
        }
      }
    } else if (node.type === 'ThrowStatement') {
      recordPossibleThrow();
    }
    terminated = true;
  };

  const walkCronLabeled = (node) => {
    const labelName = node.label?.name || null;
    const isLoopOrSwitch = node.body?.type === 'DoWhileStatement' || node.body?.type === 'SwitchStatement' || LOOP_NODE_TYPES.has(node.body?.type);
    if (isLoopOrSwitch) {
      const prev = pendingLabel;
      pendingLabel = labelName;
      try { walk(node.body); } finally { pendingLabel = prev; }
      return;
    }
    const target = { kind: 'block', label: labelName, baseLen: scopes.length, breaks: null, continues: null };
    breakTargets.push(target);
    try { walk(node.body); } finally { breakTargets.pop(); }
    const norm = terminated ? null : scopes;
    const merged = joinOptionalScopes(norm, target.breaks, joinCronScopes);
    if (merged) { scopes = merged; terminated = false; }
  };

  const detachCronOuterJumps = () => breakTargets.map((t) => {
    const snap = { target: t, breaks: t.breaks, continues: t.continues };
    t.breaks = null;
    t.continues = null;
    return snap;
  });

  const runCronFinalizerOnJump = (jumpScopes, targetBaseLen, finalizer, before) => {
    const padded = jumpScopes.length < before.length
      ? [...cloneCronScopes(jumpScopes), ...cloneCronScopes(before.slice(jumpScopes.length))]
      : cloneCronScopes(jumpScopes);
    const finRes = walkCronWithStatus(finalizer, padded);
    return finRes.terminated ? null : finRes.scopes.slice(0, targetBaseLen);
  };

  const applyCronFinalizerToOuterJumps = (snapshots, finalizer, before) => {
    const captured = snapshots.map((s) => {
      const entry = { target: s.target, newBreaks: s.target.breaks, newContinues: s.target.continues };
      s.target.breaks = s.breaks;
      s.target.continues = s.continues;
      return entry;
    });
    for (const { target, newBreaks, newContinues } of captured) {
      if (newBreaks) {
        target.breaks = joinOptionalScopes(target.breaks, runCronFinalizerOnJump(newBreaks, target.baseLen, finalizer, before), joinCronScopes);
      }
      if (newContinues) {
        target.continues = joinOptionalScopes(target.continues, runCronFinalizerOnJump(newContinues, target.baseLen, finalizer, before), joinCronScopes);
      }
    }
  };

  const newCronReturnCollector = (baseLen) => ({
    baseLen,
    state: null,
    returnKind: CRON_NONE,
    returnFns: [],
    returnIndexed: null,
    returnProps: null,
  });

  const mergeCronReturnCollector = (dst, src, postRet) => {
    const hadPrior = Boolean(dst.state);
    dst.state = joinOptionalScopes(dst.state, postRet, joinCronScopes);
    dst.returnKind |= src.returnKind;
    dst.returnFns = mergeUniqueFnLists(dst.returnFns, src.returnFns);
    if (src.returnIndexed) {
      dst.returnIndexed = dst.returnIndexed
        ? mergeSnapListsByIndex(dst.returnIndexed, src.returnIndexed)
        : src.returnIndexed;
    }
    if (src.returnProps?.size) {
      dst.returnProps = !hadPrior && !dst.returnProps
        ? cloneSinglePropMap(src.returnProps)
        : mergeSinglePropMaps(dst.returnProps, src.returnProps);
    }
  };

  const applyCronFinalizerToReturns = (savedRet, finalizer, before) => {
    if (!savedRet) return;
    const tryRet = returnCollector;
    returnCollector = savedRet;
    if (tryRet?.state) {
      const postRet = runCronFinalizerOnJump(tryRet.state, savedRet.baseLen, finalizer, before);
      if (postRet) mergeCronReturnCollector(savedRet, tryRet, postRet);
    }
  };

  const finishCronTry = (node, before, throwEntry, outerJumps, hasRetFin, savedRet) => {
    if (!node.finalizer) {
      if (!node.handler && tryThrowStack.length) {
        const outerTop = tryThrowStack[tryThrowStack.length - 1];
        outerTop.state = joinCronScopes(outerTop.state, throwEntry.state.slice(0, outerTop.baseLen));
      }
      return;
    }
    applyCronFinalizerToOuterJumps(outerJumps, node.finalizer, before);
    if (hasRetFin) applyCronFinalizerToReturns(savedRet, node.finalizer, before);
    if (!node.handler && tryThrowStack.length) {
      const outerTop = tryThrowStack[tryThrowStack.length - 1];
      const throwFin = walkCronWithStatus(node.finalizer, cloneCronScopes(throwEntry.state));
      if (!throwFin.terminated) outerTop.state = joinCronScopes(outerTop.state, throwFin.scopes.slice(0, outerTop.baseLen));
    }
    if (!terminated) {
      const finRes = walkCronWithStatus(node.finalizer, scopes);
      scopes = finRes.scopes;
      terminated = finRes.terminated;
    } else {
      walkCronWithStatus(node.finalizer, joinCronScopes(throwEntry.state, scopes));
    }
  };

  const walkCronTry = (node) => {
    const before = cloneCronScopes(scopes);
    const outerJumps = node.finalizer ? detachCronOuterJumps() : null;
    const hasRetFin = Boolean(node.finalizer && returnCollector);
    const savedRet = hasRetFin ? returnCollector : null;
    if (hasRetFin) returnCollector = newCronReturnCollector(savedRet.baseLen);
    const throwEntry = { baseLen: before.length, state: cloneCronScopes(before) };
    tryThrowStack.push(throwEntry);
    let tryRes;
    try {
      tryRes = walkCronWithStatus(node.block, cloneCronScopes(before));
    } finally {
      tryThrowStack.pop();
    }
    if (node.handler) {
      const catchIn = tryRes.terminated ? cloneCronScopes(throwEntry.state) : joinCronScopes(throwEntry.state, tryRes.scopes);
      const comb = combineBranches(tryRes, walkCronWithStatus(node.handler, catchIn), joinCronScopes);
      scopes = comb.scopes;
      terminated = comb.terminated;
    } else {
      scopes = tryRes.scopes;
      terminated = tryRes.terminated;
    }
    finishCronTry(node, before, throwEntry, outerJumps, hasRetFin, savedRet);
  };

  const runCronSwitchCase = (stmts, startScopes) => {
    const savedScopes = scopes;
    const savedTerm = terminated;
    scopes = startScopes;
    terminated = false;
    try {
      for (const stmt of stmts || []) {
        walk(stmt);
        if (terminated) break;
      }
      return { scopes, terminated };
    } finally {
      scopes = savedScopes;
      terminated = savedTerm;
    }
  };

  const walkCronSwitch = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    walk(node.discriminant);
    const before = cloneCronScopes(scopes);
    const cases = node.cases || [];
    const hasDefault = cases.some((c) => !c.test);
    const switchScope = newCronScope(false);
    for (const c of cases) hoistCronBlockFunctions(c.consequent, switchScope, before.length + 1);
    const outerLen = before.length;
    const switchBase = [...cloneCronScopes(before), switchScope];
    const target = { kind: 'switch', label, baseLen: outerLen, breaks: null, continues: null };
    let testState = cloneCronScopes(switchBase);
    const caseEntryStates = new Map();
    for (const c of cases) {
      if (!c.test) continue;
      testState = walkCronInScopes(c.test, cloneCronScopes(testState));
      caseEntryStates.set(c, cloneCronScopes(testState));
    }
    const afterAllTests = testState;
    let fallthrough = null;
    breakTargets.push(target);
    try {
      for (const c of cases) {
        const matchEntry = c.test ? caseEntryStates.get(c) : cloneCronScopes(afterAllTests);
        const start = fallthrough ? joinCronScopes(matchEntry, fallthrough) : matchEntry;
        const res = runCronSwitchCase(c.consequent, start);
        fallthrough = res.terminated ? null : res.scopes;
      }
    } finally {
      breakTargets.pop();
    }
    let merged = hasDefault ? null : afterAllTests.slice(0, outerLen);
    merged = joinOptionalScopes(merged, target.breaks, joinCronScopes);
    merged = joinOptionalScopes(merged, fallthrough ? fallthrough.slice(0, outerLen) : null, joinCronScopes);
    if (merged) { scopes = merged; terminated = false; }
    else terminated = true;
  };

  const runCronLoopPasses = (node, hasZeroIterExit, label, zeroIterScopes = null, onNextIter = null) => {
    let loopHead = cloneCronScopes(scopes);
    let exitState = hasZeroIterExit ? cloneCronScopes(zeroIterScopes || scopes) : null;
    let converged = false;
    while (!converged) {
      const target = { kind: 'loop', label, baseLen: loopHead.length, breaks: null, continues: null };
      breakTargets.push(target);
      let bodyRes;
      try {
        bodyRes = walkCronWithStatus(node.body, cloneCronScopes(loopHead));
      } finally {
        breakTargets.pop();
      }
      exitState = joinOptionalScopes(exitState, target.breaks, joinCronScopes);
      let stepState = joinOptionalScopes(bodyRes.terminated ? null : bodyRes.scopes, target.continues, joinCronScopes);
      if (!stepState) break;
      if (node.update) stepState = walkCronInScopes(node.update, stepState);
      if (node.test) stepState = walkCronInScopes(node.test, stepState);
      exitState = joinOptionalScopes(exitState, stepState, joinCronScopes);
      const iterState = onNextIter ? onNextIter(cloneCronScopes(stepState)) : stepState;
      const nextHead = joinCronScopes(loopHead, iterState);
      if (cronScopesEqual(loopHead, nextHead)) converged = true;
      else loopHead = nextHead;
    }
    return exitState;
  };

  const bindCronForOfVarDecl = (decl, targetScopeIdx, elemSnap) => {
    const targetScope = scopes[targetScopeIdx];
    recordCronBinding(decl.id, elemSnap.kind, targetScope, false);
    if (decl.id?.type === 'Identifier' && elemSnap.fns.length) setLocalFns(targetScope, decl.id.name, elemSnap.fns);
    if (decl.id?.type === 'Identifier' && elemSnap.objRefs?.size) targetScope.objRefs.set(decl.id.name, new Set(elemSnap.objRefs));
    if (decl.id?.type === 'Identifier' && elemSnap.props?.size) targetScope.propOrigins.set(decl.id.name, cloneSinglePropMap(elemSnap.props));
    else if (decl.id?.type === 'ObjectPattern' && elemSnap.props?.size) {
      applyCronObjPatternFromProps(decl.id, elemSnap.props, () => targetScope, targetScope);
    }
    applyNestedIndexedToTarget(decl.id, elemSnap, targetScope, bindCronArrayFromIndexed);
    applyCronPatternDefaults(decl.id, targetScopeIdx, false, elemSnap);
    recordPossibleThrow();
  };

  const bindCronForOfExprLeft = (left, elemSnap) => {
    recordCronBinding(left, elemSnap.kind, scopes, true);
    if (left.type === 'Identifier') {
      const owner = findCronOwnerScope(scopes, left.name);
      if (elemSnap.fns.length) setLocalFns(owner, left.name, elemSnap.fns);
      if (elemSnap.indexed?.length) owner.indexedOrigins.set(left.name, elemSnap.indexed.slice());
      if (elemSnap.objRefs?.size) owner.objRefs.set(left.name, new Set(elemSnap.objRefs));
      if (elemSnap.props?.size) owner.propOrigins.set(left.name, cloneSinglePropMap(elemSnap.props));
    } else if (left.type === 'ArrayPattern' && elemSnap.indexed?.length) {
      assignCronArrayFromIndexed(left, elemSnap.indexed);
    } else if (left.type === 'ObjectPattern' && elemSnap.props?.size) {
      applyCronObjPatternFromProps(left, elemSnap.props, (n) => findCronOwnerScope(scopes, n));
    }
    applyCronPatternDefaults(left, -1, true, elemSnap);
    recordPossibleThrow();
  };

  const bindCronForOfLeft = (left, elemSnap) => {
    if (!left) return;
    if (left.type === 'VariableDeclaration') {
      const decl = left.declarations?.[0];
      if (!decl) return;
      bindCronForOfVarDecl(decl, left.kind === 'var' ? findFunctionScopeIdx(scopes) : scopes.length - 1, elemSnap);
      return;
    }
    bindCronForOfExprLeft(left, elemSnap);
  };

  const rebindCronForOfInScopes = (node, startScopes) => {
    const saved = scopes;
    const savedTerm = terminated;
    scopes = startScopes;
    terminated = false;
    try {
      const elemSnaps = collectArrayElementSnaps(
        node.right,
        makeCronSnap,
        (n) => lookupIndexedList(scopes, n),
        callReturnIndexed,
        scopes,
      );
      bindCronForOfLeft(node.left, mergeIterableElementSnaps(elemSnaps));
      return scopes;
    } finally {
      scopes = saved;
      terminated = savedTerm;
    }
  };

  const walkCronLoop = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    const hasLoopScope = node.type !== 'WhileStatement';
    if (hasLoopScope) scopes.push(newCronScope(false));
    try {
      let preBind = null;
      let onNextIter = null;
      if (node.type === 'ForOfStatement') {
        if (node.right) walk(node.right);
        preBind = cloneCronScopes(scopes);
        rebindCronForOfInScopes(node, scopes);
        onNextIter = (iterScopes) => rebindCronForOfInScopes(node, iterScopes);
      } else {
        for (const part of [node.init, node.right, node.left, node.test]) if (part) walk(part);
      }
      scopes = runCronLoopPasses(node, true, label, preBind, onNextIter);
      terminated = false;
    } finally {
      if (hasLoopScope) scopes.pop();
    }
  };

  const walkCronDoWhile = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    const exitState = runCronLoopPasses(node, false, label);
    if (exitState) { scopes = exitState; terminated = false; }
    else terminated = true;
  };

  const logicalAssignCronIdentifier = (node, right) => {
    const owner = findCronOwnerScope(scopes, node.left.name);
    const snap = makeCronSnapIn(node.right, right);
    const rightIndexed = resolveIndexedListExpr(
      node.right,
      (a) => makeCronSnapIn(a, right),
      (n) => lookupIndexedList(right, n),
      callReturnIndexed,
    );
    if (snap.kind) owner.bindings.set(node.left.name, (owner.bindings.get(node.left.name) || CRON_NONE) | snap.kind);
    if (snap.fns.length) addLocalFns(owner, node.left.name, snap.fns);
    const prevUndef = Boolean(owner.maybeUndefined.get(node.left.name));
    const prevNonCall = Boolean(owner.maybeNonCallable.get(node.left.name));
    if (node.operator === '&&=') {
      owner.maybeUndefined.set(node.left.name, prevUndef || snap.maybeUndefined);
      owner.maybeNonCallable.set(node.left.name, true);
    } else if (node.operator === '??=') {
      owner.maybeUndefined.set(node.left.name, prevUndef && snap.maybeUndefined);
      owner.maybeNonCallable.set(node.left.name, prevUndef ? Boolean(snap.maybeNonCallable) : (prevNonCall || Boolean(snap.maybeNonCallable)));
    } else {
      owner.maybeUndefined.set(node.left.name, Boolean(snap.maybeUndefined));
      owner.maybeNonCallable.set(node.left.name, prevUndef ? Boolean(snap.maybeNonCallable) : (prevNonCall || Boolean(snap.maybeNonCallable)));
    }
    const rightRefs = resolveExprArrayRefs(right, node.right, callReturnIndexed);
    const rightObjRefs = resolveExprObjRefs(right, node.right, callReturnIndexed);
    const rightProps = collectObjectPropSnaps(node.right, (a) => makeCronSnapIn(a, right), right, callReturnIndexed);
    mergeLogicalIdRefFields(owner, node.left.name, rightIndexed, rightRefs, rightObjRefs, rightProps);
  };

  const applyCronPropAssign = (leftExpr, rightNode, rightScopes, isDirectEqual, preLeftObjRefs = null) => {
    if (!isMemberLike(leftExpr)) return false;
    const propName = memberPropName(leftExpr);
    if (!propName) return false;
    const fallbackName = identOrThisName(leftExpr.object);
    const targetRefs = preLeftObjRefs || resolveExprObjRefs(scopes, leftExpr.object, callReturnIndexed);
    const targets = collectAliasedObjTargets(
      scopes,
      targetRefs,
      fallbackName ? findCronOwnerScope(scopes, fallbackName) : null,
      fallbackName,
    );
    const snap = makeCronSnapIn(rightNode, rightScopes);
    for (const target of targets) {
      updatePropOriginField(target.scope, target.name, propName, snap, isDirectEqual && target.isExact);
    }
    const nested = mutateNestedObjRefsInScopes(
      scopes,
      targetRefs,
      (s, isExact) => updateSnapPropField(s, propName, snap, isDirectEqual && isExact),
    );
    return Boolean(targets.length || nested);
  };

  const updateAliasedScheduleProp = (leftExpr, rightNode, rightScopes, isDirectEqual, preLeftObjRefs = null) => {
    const fallbackName = identOrThisName(leftExpr.object);
    const targetRefs = preLeftObjRefs || resolveExprObjRefs(scopes, leftExpr.object, callReturnIndexed);
    const targets = collectAliasedObjTargets(
      scopes,
      targetRefs,
      fallbackName ? findCronOwnerScope(scopes, fallbackName) : null,
      fallbackName,
    );
    const rhsIsFn = Boolean(evalCronKind(rightNode, rightScopes, callReturnKinds) & CRON_FN_CHECKABLE);
    const snap = makeCronSnapIn(rightNode, rightScopes);
    for (const target of targets) {
      const cur = target.scope.bindings.get(target.name) || CRON_NONE;
      if (isDirectEqual && target.isExact) target.scope.bindings.set(target.name, rhsIsFn ? (cur | CRON_OBJ) : (cur & ~CRON_OBJ));
      else if (rhsIsFn) target.scope.bindings.set(target.name, cur | CRON_OBJ);
      updatePropOriginField(target.scope, target.name, 'schedule', snap, isDirectEqual && target.isExact);
    }
    mutateNestedObjRefsInScopes(
      scopes,
      targetRefs,
      (s, isExact) => updateSnapScheduleProp(s, rhsIsFn, snap, isDirectEqual && isExact),
    );
  };

  const walkCronLogicalAssign = (node) => {
    const before = cloneCronScopes(scopes);
    const leftElemRefs = snapshotArrayElemTargetRefs(node.left, scopes, callReturnIndexed);
    const leftObjRefs = snapshotObjPropTargetRefs(node.left, scopes, callReturnIndexed);
    const right = walkCronInScopes(node.right, cloneCronScopes(before));
    scopes = joinCronScopes(before, right);
    if (node.left?.type === 'Identifier') {
      logicalAssignCronIdentifier(node, right);
    } else if (isNamedProp(node.left, 'schedule')) {
      updateAliasedScheduleProp(node.left, node.right, right, false, leftObjRefs);
    } else if (!applyArrayElemAssign({
      leftExpr: node.left,
      ownerLookup: (n) => findCronOwnerScope(scopes, n),
      makeSnap: () => makeCronSnapIn(node.right, right),
      isDirectEqual: false,
      walkFn: walk,
      afterFn: () => {},
      scopes,
      preLeftRefs: leftElemRefs,
      callIndexedSource: callReturnIndexed,
    })) {
      applyCronPropAssign(node.left, node.right, right, false, leftObjRefs);
      if (node.left) walk(node.left);
    }
    recordPossibleThrow();
  };

  const assignCronScheduleProp = (node, preLeftObjRefs = null) => {
    updateAliasedScheduleProp(node.left, node.right, scopes, node.operator === '=', preLeftObjRefs);
    if (node.operator === '=') walkMemberChildren(node.left, walk);
    else walk(node.left);
    recordPossibleThrow();
  };

  const assignCronEqual = (left, right) => {
    const rightRefs = resolveExprArrayRefs(scopes, right, callReturnIndexed);
    const rightObjRefs = resolveExprObjRefs(scopes, right, callReturnIndexed);
    const rightFns = resolveFnNodes(right, scopes, callReturnFns, callReturnIndexed);
    const rightIndexed = resolveCronInitIndexed(right);
    const rightProps = collectObjectPropSnaps(right, makeCronSnap, scopes, callReturnIndexed);
    recordCronBinding(left, evalCronKind(right, scopes, callReturnKinds), scopes, true);
    if (left?.type === 'Identifier') {
      const owner = findCronOwnerScope(scopes, left.name);
      if (rightFns.length) setLocalFns(owner, left.name, rightFns);
      if (rightIndexed) owner.indexedOrigins.set(left.name, rightIndexed.slice());
      if (rightRefs?.size) owner.arrayRefs.set(left.name, new Set(rightRefs));
      else owner.arrayRefs.delete(left.name);
      if (rightObjRefs?.size) owner.objRefs.set(left.name, new Set(rightObjRefs));
      else owner.objRefs.delete(left.name);
      if (rightProps?.size) owner.propOrigins.set(left.name, rightProps);
      else owner.propOrigins.delete(left.name);
      owner.maybeUndefined.set(left.name, isCronMaybeUndefined(right));
      owner.maybeNonCallable.set(left.name, isCronMaybeNonCallable(right));
    } else if (left?.type === 'ArrayPattern' && rightIndexed) {
      assignCronArrayFromIndexed(left, rightIndexed);
    } else if (left?.type === 'ObjectPattern' && rightProps?.size) {
      applyCronObjPatternFromProps(left, rightProps, (n) => findCronOwnerScope(scopes, n));
    }
  };

  const walkCronAssignment = (node) => {
    if (node.operator === '&&=' || node.operator === '||=' || node.operator === '??=') {
      walkCronLogicalAssign(node);
      return;
    }
    const leftElemRefs = snapshotArrayElemTargetRefs(node.left, scopes, callReturnIndexed);
    const leftLenRefs = isNamedProp(node.left, 'length') ? resolveExprArrayRefs(scopes, node.left.object, callReturnIndexed) : null;
    const leftObjRefs = snapshotObjPropTargetRefs(node.left, scopes, callReturnIndexed);
    walk(node.right);
    if (isNamedProp(node.left, 'schedule')) {
      assignCronScheduleProp(node, leftObjRefs);
      return;
    }
    if (applyArrayElemAssign({
      leftExpr: node.left,
      ownerLookup: (n) => findCronOwnerScope(scopes, n),
      makeSnap: () => makeCronSnap(node.right),
      isDirectEqual: node.operator === '=',
      walkFn: walk,
      afterFn: recordPossibleThrow,
      scopes,
      preLeftRefs: leftElemRefs,
      callIndexedSource: callReturnIndexed,
    })) {
      return;
    }
    if (applyArrayLengthAssign({
      leftExpr: node.left,
      rightExpr: node.right,
      ownerLookup: (n) => findCronOwnerScope(scopes, n),
      isDirectEqual: node.operator === '=',
      walkFn: walk,
      afterFn: recordPossibleThrow,
      scopes,
      preLeftRefs: leftLenRefs,
      callIndexedSource: callReturnIndexed,
    })) {
      return;
    }
    if (applyCronPropAssign(node.left, node.right, scopes, node.operator === '=', leftObjRefs)) {
      if (node.operator === '=') walkMemberChildren(node.left, walk);
      else walk(node.left);
      recordPossibleThrow();
      return;
    }
    const rhsSnap = node.operator === '=' ? makeCronSnap(node.right) : null;
    if (node.operator === '=') assignCronEqual(node.left, node.right);
    applyCronPatternDefaults(node.left, -1, true, rhsSnap);
    recordPossibleThrow();
  };

  const applyCronHelperEffects = (res, depth, isDeferredAsync = false, allowTerminate = true) => {
    if (!res) return;
    if (!isDeferredAsync && res.throwOut && tryThrowStack.length) {
      const outerTop = tryThrowStack[tryThrowStack.length - 1];
      outerTop.state = joinCronScopes(outerTop.state, res.throwOut.slice(0, outerTop.baseLen));
    }
    if (res.normalOut) {
      const nextOuter = isDeferredAsync
        ? joinCronScopes(scopes.slice(0, depth), res.normalOut)
        : cloneCronScopes(res.normalOut);
      scopes = [...nextOuter, ...scopes.slice(depth)];
      recordPossibleThrow();
    } else if (!isDeferredAsync && allowTerminate) {
      terminated = true;
    }
  };

  const applyCronDefaultExtras = (left, defProps, defIndexed, fnScope) => {
    if (left?.type === 'Identifier') {
      if (defProps?.size) {
        const merged = mergeSinglePropMaps(fnScope.propOrigins.get(left.name), defProps);
        if (merged?.size) fnScope.propOrigins.set(left.name, merged);
      }
      if (defIndexed) {
        const prev = fnScope.indexedOrigins.get(left.name) || [];
        fnScope.indexedOrigins.set(left.name, mergeSnapListsByIndex(prev, defIndexed));
      }
      return;
    }
    if (defProps?.size && left?.type === 'ObjectPattern') applyCronObjPatternFromProps(left, defProps, () => fnScope, fnScope);
    if (defIndexed && left?.type === 'ArrayPattern') bindCronArrayFromIndexed(left, defIndexed, fnScope);
  };

  const bindCronDefaultParam = (param, idx, fnScope) => {
    walk(param.right);
    const defTaint = collectCronParamTaint(param.left, param.right, idx, scopes, callReturnKinds);
    if (defTaint) recordCronBinding(defTaint.pattern, defTaint.kind, fnScope, false);
    if (param.left?.type === 'Identifier') {
      addLocalFns(fnScope, param.left.name, resolveFnNodes(param.right, scopes, callReturnFns, callReturnIndexed));
      if (isCronMaybeUndefined(param.right)) fnScope.maybeUndefined.set(param.left.name, true);
    }
    const defProps = collectObjectPropSnaps(param.right, makeCronSnap, scopes, callReturnIndexed);
    const defIndexed = resolveCronInitIndexed(param.right);
    applyCronDefaultExtras(param.left, defProps, defIndexed, fnScope);
    return makeCronSnap(param.right);
  };

  const prepareCronHelperState = (fnNode, argSnaps, captured, thisSnap = null) => {
    const paramsState = collectCallParamsState(
      fnNode.params || [],
      argSnaps,
      (target, snap, idx) => cronTaintFromKind(target, idx, snap.kind),
    );
    const baseCapSig = capturedCronSignature(captured, false, false);
    const argsState = prepareHelperArgumentsState(fnNode, argSnaps);
    const { explicitProps, explicitObjRefs, capSig, includeClean, includeObjRefs } = resolveHelperCleanProps(
      paramsState, fnNode, captured, baseCapSig, capturedCronSignature, thisSnap, Boolean(argsState.argsList?.length),
    );
    const thisState = prepareHelperThisState(thisSnap, includeClean, includeObjRefs);
    const sig = buildCallCacheSig(
      paramsState.explicitTaints, paramsState.explicitFns, paramsState.defaultIdxs, capSig,
      paramsState.restSnaps, paramsState.explicitIndexed, paramsState.explicitUndefs,
      paramsState.explicitNonCallables, paramsState.explicitRefs, explicitProps,
      paramsState.explicitObjProps, explicitObjRefs, thisState.thisSig, argsState.argsSig,
    );
    return { paramsState, explicitProps, explicitObjRefs, ...thisState, ...argsState, sig };
  };

  const bindCronSlot = (slot, idx, state, fnScope, fnScopeIdx) => {
    const { paramsState, explicitProps, explicitObjRefs } = state;
    const {
      explicitTaints, explicitFns, explicitIndexed, explicitRefs,
      explicitObjProps, explicitUndefs, explicitNonCallables, defaultIdxs,
    } = paramsState;
    if (slot.restName) {
      fnScope.indexedOrigins.set(slot.restName, boundIndexedOrigins(slot.snaps));
      return;
    }
    const { param } = slot;
    bindCronPatternClean(param, fnScope);
    if (explicitTaints.has(idx)) recordCronBinding(explicitTaints.get(idx).pattern, explicitTaints.get(idx).kind, fnScope, false);
    if (explicitFns.has(idx)) addLocalFns(fnScope, explicitFns.get(idx).name, explicitFns.get(idx).fns);
    if (explicitRefs.has(idx)) fnScope.arrayRefs.set(explicitRefs.get(idx).name, new Set(explicitRefs.get(idx).refs));
    if (explicitObjRefs?.has(idx)) fnScope.objRefs.set(explicitObjRefs.get(idx).name, new Set(explicitObjRefs.get(idx).refs));
    if (explicitProps.has(idx)) fnScope.propOrigins.set(explicitProps.get(idx).name, cloneSinglePropMap(explicitProps.get(idx).props));
    if (explicitObjProps.has(idx)) {
      applyCronObjPatternFromProps(explicitObjProps.get(idx).pattern, explicitObjProps.get(idx).props, () => fnScope, fnScope);
    }
    if (explicitUndefs.has(idx)) fnScope.maybeUndefined.set(explicitUndefs.get(idx), true);
    if (explicitNonCallables.has(idx)) fnScope.maybeNonCallable.set(explicitNonCallables.get(idx), true);
    if (explicitIndexed.has(idx)) {
      const info = explicitIndexed.get(idx);
      if (info.kind === 'id') fnScope.indexedOrigins.set(info.name, info.list.slice());
      else bindCronArrayFromIndexed(info.pattern, info.list, fnScope);
    }
    const suppliedSnap = slot.hasSnap ? slot.snap : null;
    if (defaultIdxs.includes(idx)) {
      const defSnap = bindCronDefaultParam(param, idx, fnScope);
      applyCronPatternDefaults(param.left, fnScopeIdx, false, suppliedSnap ? mergeTwoSnaps(suppliedSnap, defSnap) : defSnap);
    } else {
      applyCronPatternDefaults(param.type === 'AssignmentPattern' ? param.left : param, fnScopeIdx, false, suppliedSnap);
    }
  };

  const bindCronArgumentsSnap = (fnScope, state) => {
    bindCronArgumentsClean(fnScope);
    if (state.argsList?.length) fnScope.indexedOrigins.set('arguments', state.argsList.slice());
  };

  const runCronHelperPass = (fnNode, state, passCaptured, effectDepth) => {
    const fnScope = newCronScope(true);
    const fnScopeIdx = passCaptured.length;
    passCaptured.push(fnScope);
    const bindCallParams = () => {
      if (fnNode.type !== 'ArrowFunctionExpression') {
        bindCronThisClean(fnScope);
        bindCronThisSnap(fnScope, state);
        bindCronArgumentsSnap(fnScope, state);
      }
      state.paramsState.slots.forEach(
        (slot, idx) => bindCronSlot(slot, idx, state, fnScope, fnScopeIdx),
      );
    };
    return runIsolatedCronBody(passCaptured, bindCallParams, fnNode.body, effectDepth);
  };

  const applyCronHelperResult = (fnNode, res, effectDepth, callNode, effectMode, allowTerminate) => {
    if (!res) return;
    if (callNode && !fnNode.generator) {
      if (res.returnKind) callReturnKinds.set(callNode, (callReturnKinds.get(callNode) || CRON_NONE) | res.returnKind);
      recordCallReturnFns(callReturnFns, callNode, res.returnFns);
      recordCallReturnIndexed(callReturnIndexed, callNode, res.returnIndexed);
      recordCallReturnProps(callReturnIndexed, callNode, res.returnProps);
    }
    const isDeferred = effectMode === 'deferred'
      || Boolean(fnNode.generator || (fnNode.async && (!callNode || !awaitedCalls.has(callNode))));
    applyCronHelperEffects(res, effectDepth, isDeferred, allowTerminate);
  };

  const handleActiveCronCall = (fnNode, fullArgSnaps, captured, effectDepth, callNode, effectMode, activeThis) => {
    const frame = activeHelpers.get(fnNode);
    frame.sawRecursiveCall = true;
    markIncompleteAncestorHelpers(activeHelperStack, frame.stackIdx);
    frame.mergedArgs = mergeCallArgSnapLists(frame.mergedArgs, fullArgSnaps);
    if (activeThis) {
      const cleanThis = toCleanIndexedSnap(activeThis);
      frame.mergedThis = frame.mergedThis ? mergeTwoSnaps(frame.mergedThis, cleanThis) : cleanThis;
    }
    frame.mergedCaptured = joinCronScopes(frame.mergedCaptured, captured);
    applyCronHelperResult(fnNode, frame.result, effectDepth, callNode, effectMode, false);
  };

  const runCronFixedPoint = (fnNode, initialState, fullArgSnaps, captured, effectDepth, activeThis) => {
    const frame = {
      fnNode,
      stackIdx: activeHelperStack.length,
      mergedArgs: fullArgSnaps.map((s) => toCleanIndexedSnap(s)),
      mergedThis: activeThis ? toCleanIndexedSnap(activeThis) : null,
      mergedCaptured: cloneCronScopes(captured),
      result: null,
      sawRecursiveCall: false,
      usedIncompleteAncestor: false,
    };
    activeHelperStack.push(frame);
    activeHelpers.set(fnNode, frame);
    try {
      let curState = initialState;
      let curSig = initialState.sig;
      for (let pass = 0; pass < MAX_RECURSIVE_HELPER_PASSES; pass += 1) {
        frame.sawRecursiveCall = false;
        const passRes = runCronHelperPass(fnNode, curState, cloneCronScopes(frame.mergedCaptured), effectDepth);
        const nextRes = mergeHelperResults(frame.result, passRes, joinCronScopes, true);
        if (pass === 0 && !frame.sawRecursiveCall) {
          frame.result = nextRes;
          break;
        }
        const nextState = prepareCronHelperState(fnNode, frame.mergedArgs, frame.mergedCaptured, frame.mergedThis);
        const resSame = helperResultsEqual(frame.result, nextRes, cronScopesEqual, true);
        frame.result = nextRes;
        if (nextState.sig === curSig && resSame) break;
        curSig = nextState.sig;
        curState = nextState;
      }
      if (!frame.usedIncompleteAncestor) getHelperCache(checkedHelpers, fnNode).set(initialState.sig, frame.result);
      return frame.result;
    } finally {
      activeHelperStack.pop();
      activeHelpers.delete(fnNode);
    }
  };

  const invokeCronHelper = (entry, argSnaps, callNode, effectMode = true, thisSnap = null) => {
    const fnNode = entry.node;
    const fullArgSnaps = entry.boundArgs?.length ? [...entry.boundArgs, ...argSnaps] : argSnaps;
    const rawThis = fnNode.type === 'ArrowFunctionExpression' ? null : (entry.boundThis || thisSnap);
    const activeThis = (rawThis && getFnCleanPropFlags(fnNode).hasThis) ? rawThis : null;
    const { captured, effectDepth } = buildHelperCapturedScopes(entry, scopes, cloneCronScopes);
    if (activeHelpers.has(fnNode)) {
      handleActiveCronCall(fnNode, fullArgSnaps, captured, effectDepth, callNode, effectMode, activeThis);
      return;
    }
    const initialState = prepareCronHelperState(fnNode, fullArgSnaps, captured, activeThis);
    const fnCache = getHelperCache(checkedHelpers, fnNode);
    const res = fnCache.has(initialState.sig)
      ? fnCache.get(initialState.sig)
      : runCronFixedPoint(fnNode, initialState, fullArgSnaps, captured, effectDepth, activeThis);
    applyCronHelperResult(fnNode, res, effectDepth, callNode, effectMode, true);
  };

  function evalCronGetterEntries(entries, recvSnap, effectMode) {
    if (!entries?.length) return null;
    const cbKey = {};
    for (const entry of entries) invokeCronHelper(entry, [], cbKey, effectMode, recvSnap);
    const kind = callReturnKinds.get(cbKey) || CRON_NONE;
    const indexed = callReturnIndexed.get(cbKey) || null;
    const props = callReturnProps.get(cbKey) || null;
    const fns = callReturnFns.get(cbKey) || [];
    if (!kind && !indexed?.length && !props?.size && !fns.length) return { fns: [] };
    return { kind, indexed, props, fns };
  }

  const walkCronHelperCall = (callNode, entries, argSnaps, thisSnap = null) => {
    if (!entries.length) return;
    runMultiTargetCall(
      entries,
      cloneCronScopes,
      joinCronScopes,
      () => ({ scopes, terminated }),
      (s, t) => { scopes = s; terminated = t; },
      (entry) => invokeCronHelper(entry, argSnaps, callNode, true, thisSnap),
    );
  };

  const invokeCronPromiseCbEntries = (entries, argSnaps, callNode, recordReturn) => {
    for (const entry of (entries || [])) {
      invokeCronHelper(entry, argSnaps, recordReturn ? callNode : null, 'deferred');
    }
  };

  const snapshotCronPromiseReceiver = (callee) => {
    if (!isNamedProp(callee, 'then') && !isNamedProp(callee, 'catch') && !isNamedProp(callee, 'finally')) return null;
    const recv = callee.object;
    return {
      expr: recv,
      kind: evalCronKind(recv, scopes, callReturnKinds),
      fns: resolveFnNodes(recv, scopes, callReturnFns, callReturnIndexed),
      indexed: resolveCronInitIndexed(recv),
      props: collectObjectPropSnaps(recv, makeCronSnap, scopes, callReturnIndexed),
    };
  };

  const walkCronPromiseReaction = (callNode, receiverSnap, argSnaps = []) => {
    if (!receiverSnap) return;
    const isThen = isNamedProp(callNode.callee, 'then');
    const isCatch = isNamedProp(callNode.callee, 'catch');
    const isFinally = isNamedProp(callNode.callee, 'finally');
    if (isFinally) {
      invokeCronPromiseCbEntries(argSnaps[0]?.fns, [], callNode, false);
      return;
    }
    const recordReceiverPassthrough = () => {
      if (receiverSnap.kind) callReturnKinds.set(callNode, (callReturnKinds.get(callNode) || CRON_NONE) | receiverSnap.kind);
      recordCallReturnFns(callReturnFns, callNode, receiverSnap.fns);
      recordCallReturnIndexed(callReturnIndexed, callNode, receiverSnap.indexed);
      recordCallReturnProps(callReturnIndexed, callNode, receiverSnap.props);
    };
    if (isCatch) {
      recordReceiverPassthrough();
      invokeCronPromiseCbEntries(argSnaps[0]?.fns, [], callNode, true);
      return;
    }
    if (!isThen) return;
    const onFulfilled = argSnaps[0];
    if (!onFulfilled || onFulfilled.maybeNonCallable) recordReceiverPassthrough();
    if (onFulfilled?.fns?.length) invokeCronPromiseCbEntries(onFulfilled.fns, [receiverSnap], callNode, true);
    if (argSnaps[1]?.fns?.length) invokeCronPromiseCbEntries(argSnaps[1].fns, [], callNode, true);
  };

  const walkCronAwait = (node) => {
    markAwaitedCalls(node.argument, awaitedCalls);
    visitChildren(node);
  };

  const updateCronObjectAssignTarget = (target, hasCron, mergedProps) => {
    const cur = target.scope.bindings.get(target.name) || CRON_NONE;
    if (target.isExact) {
      target.scope.bindings.set(target.name, hasCron ? (cur | CRON_OBJ) : (cur & ~CRON_OBJ));
      if (mergedProps?.size) target.scope.propOrigins.set(target.name, cloneSinglePropMap(mergedProps));
      else target.scope.propOrigins.delete(target.name);
      return;
    }
    if (hasCron) target.scope.bindings.set(target.name, cur | CRON_OBJ);
    if (mergedProps?.size) {
      const merged = mergeSinglePropMaps(target.scope.propOrigins.get(target.name), mergedProps);
      if (merged?.size) target.scope.propOrigins.set(target.name, merged);
    }
  };

  const mergeObjectAssignHasCron = (argSnaps) => {
    let hasCron = false;
    for (const snap of argSnaps) {
      if (snap.expr?.type === 'ObjectExpression') {
        hasCron = objectExprHasCron(snap.expr, scopes, callReturnKinds, hasCron);
      } else if ((snap.kind & CRON_OBJ) || (snap.props?.get('schedule')?.kind & CRON_FN_CHECKABLE)) {
        hasCron = true;
      } else if (snap.props?.get('schedule')?.isCleanProp) {
        hasCron = false;
      }
    }
    return hasCron;
  };

  const applyCronObjectAssign = (callNode, argSnaps) => {
    if (!isObjectAssignCallee(callNode.callee) || !argSnaps.length) return;
    const resolvedSnaps = evalAssignSourceGetters(argSnaps, (gs, rs) => evalCronGetterEntries(gs, rs, true));
    const hasCron = mergeObjectAssignHasCron(resolvedSnaps);
    const mergedProps = mergeObjectAssignProps(resolvedSnaps);
    if (hasCron) callReturnKinds.set(callNode, (callReturnKinds.get(callNode) || CRON_NONE) | CRON_OBJ);
    recordCallReturnProps(callReturnIndexed, callNode, mergedProps);
    const fallbackName = identOrThisName(argSnaps[0]?.expr);
    const targets = collectAliasedObjTargets(
      scopes,
      argSnaps[0]?.objRefs,
      fallbackName ? findCronOwnerScope(scopes, fallbackName) : null,
      fallbackName,
    );
    for (const target of targets) updateCronObjectAssignTarget(target, hasCron, mergedProps);
    const nested = mutateNestedObjRefsInScopes(
      scopes,
      argSnaps[0]?.objRefs,
      (s, isExact) => updateSnapObjectAssignCron(s, hasCron, mergedProps, isExact),
    );
    if (targets.length || nested) recordPossibleThrow();
  };

  const applyCronArrayPush = (pushReceiver, argSnaps) => {
    if (!pushReceiver || !argSnaps.length) return;
    const sameRecv = Boolean(
      pushReceiver.refs?.size
      && setsIntersect(pushReceiver.refs, resolveExprArrayRefs(scopes, pushReceiver.obj, callReturnIndexed)),
    );
    const allowFallback = !pushReceiver.refs?.size || sameRecv;
    const targets = collectAliasedTargets(
      scopes,
      pushReceiver.refs,
      allowFallback ? pushReceiver.fallbackOwner : null,
      allowFallback ? pushReceiver.fallbackName : null,
    );
    for (const target of targets) {
      appendIndexedOrigins(
        target.scope,
        target.name,
        argSnaps,
        target.isExact && !lookupMaybeUndefined(scopes, target.name),
      );
    }
    const nested = mutateNestedArrayRefsInScopes(scopes, pushReceiver.refs, (s, isExact) => {
      const nextIdx = computePushedList(s.indexed || [], argSnaps, isExact);
      return finalizeMutatedSnap({ ...s, indexed: nextIdx.length ? nextIdx : null });
    });
    if (targets.length || nested) recordPossibleThrow();
  };

  const applyCronBindCall = (callNode, rawArgSnaps, targetEntries, baseKind) => {
    if (!targetEntries.length && !(baseKind & CRON_FN_ANY)) return;
    const boundArgs = rawArgSnaps.slice(1);
    if (targetEntries.length) recordCallReturnFns(callReturnFns, callNode, bindLocalFnEntries(targetEntries, boundArgs, rawArgSnaps[0] || null));
    if (!(baseKind & CRON_FN_ANY)) return;
    const nextKind = applyCronBindArgs(baseKind, boundArgs, hasUnknownBindSpread(callNode.arguments, boundArgs));
    if (nextKind) callReturnKinds.set(callNode, (callReturnKinds.get(callNode) || CRON_NONE) | nextKind);
  };

  const buildCronMapOut = (method, cbKind, cbFns, cbIdx, cbProps) => {
    if (method === 'flatMap' && cbIdx?.length) {
      return { ...mergeIterableElementSnaps(cbIdx), isTailSummary: true };
    }
    return { isTailSummary: true, kind: cbKind, fns: cbFns, indexed: cbIdx, props: cbProps || null };
  };

  const recordCronIterReturn = (method, callNode, elemSnap, cbKey) => {
    if (method === 'filter') {
      if (hasInterestingSnap([elemSnap])) {
        recordCallReturnIndexed(callReturnIndexed, callNode, [{ ...elemSnap, isTailSummary: true }]);
      }
      return;
    }
    if (method === 'find' || method === 'findLast') {
      if (elemSnap.kind) callReturnKinds.set(callNode, (callReturnKinds.get(callNode) || CRON_NONE) | elemSnap.kind);
      recordCallReturnFns(callReturnFns, callNode, elemSnap.fns);
      recordCallReturnIndexed(callReturnIndexed, callNode, elemSnap.indexed);
      recordCallReturnProps(callReturnIndexed, callNode, elemSnap.props);
      return;
    }
    const cbKind = callReturnKinds.get(cbKey) || CRON_NONE;
    const cbFns = callReturnFns.get(cbKey) || [];
    const cbIdx = callReturnIndexed.get(cbKey) || null;
    const cbProps = callReturnProps.get(cbKey) || null;
    if (method === 'map' || method === 'flatMap') {
      const outSnap = buildCronMapOut(method, cbKind, cbFns, cbIdx, cbProps);
      if (hasInterestingSnap([outSnap])) recordCallReturnIndexed(callReturnIndexed, callNode, [outSnap]);
    }
  };

  const walkCronReduceCall = (method, callNode, rawArgSnaps, elemSnaps, isKnownEmpty) => {
    const hasInit = rawArgSnaps.length >= 2;
    const cbEntries = rawArgSnaps[0]?.fns || [];
    if (!elemSnaps.length && !hasInit && !cbEntries.length) return;
    const initSnap = hasInit ? toCleanIndexedSnap(rawArgSnaps[1]) : null;
    const elemSnap = elemSnaps.length ? toCleanIndexedSnap(mergeIterableElementSnaps(elemSnaps)) : { fns: [] };
    const arrSnap = { fns: [], indexed: elemSnaps.length ? boundIndexedOrigins(elemSnaps) : null };
    const cbKey = {};
    if (cbEntries.length && !reduceAlwaysSkipsCallback(callNode.callee.object, elemSnaps, hasInit, isKnownEmpty)) {
      const initialAcc = hasInit ? initSnap : elemSnap;
      const canRunTwice = reduceCanRunTwice(elemSnaps, hasInit);
      runReduceFixedPoint(cbEntries, initialAcc, elemSnap, arrSnap, canRunTwice, (cbArgs) => {
        for (const entry of cbEntries) invokeCronHelper(entry, cbArgs, cbKey, 'deferred');
        return {
          kind: callReturnKinds.get(cbKey) || CRON_NONE,
          fns: callReturnFns.get(cbKey) || [],
          indexed: callReturnIndexed.get(cbKey) || null,
          props: callReturnProps.get(cbKey) || null,
        };
      });
      const cbKind = callReturnKinds.get(cbKey) || CRON_NONE;
      if (cbKind) callReturnKinds.set(callNode, (callReturnKinds.get(callNode) || CRON_NONE) | cbKind);
      recordCallReturnFns(callReturnFns, callNode, callReturnFns.get(cbKey) || []);
      recordCallReturnIndexed(callReturnIndexed, callNode, callReturnIndexed.get(cbKey) || null);
      recordCallReturnProps(callReturnIndexed, callNode, callReturnProps.get(cbKey));
    }
    const skipSnap = reduceSkipFallbackSnap(method, elemSnaps, hasInit, initSnap);
    if (skipSnap) {
      if (skipSnap.kind) callReturnKinds.set(callNode, (callReturnKinds.get(callNode) || CRON_NONE) | skipSnap.kind);
      recordCallReturnFns(callReturnFns, callNode, skipSnap.fns);
      recordCallReturnIndexed(callReturnIndexed, callNode, skipSnap.indexed);
      recordCallReturnProps(callReturnIndexed, callNode, skipSnap.props);
    }
  };

  const walkCronArrayIterCall = (callNode, rawArgSnaps, iterRecv) => {
    if (!iterRecv) return;
    const { method, elems: elemSnaps, isKnownEmpty } = iterRecv;
    if (ARRAY_REDUCE_METHODS.has(method)) { walkCronReduceCall(method, callNode, rawArgSnaps, elemSnaps, isKnownEmpty); return; }
    const cbEntries = rawArgSnaps[0]?.fns || [];
    if (!elemSnaps.length && (isKnownEmpty || !cbEntries.length)) return;
    const elemSnap = elemSnaps.length ? toCleanIndexedSnap(mergeIterableElementSnaps(elemSnaps)) : { fns: [] };
    const arrSnap = { fns: [], indexed: elemSnaps.length ? boundIndexedOrigins(elemSnaps) : null };
    const cbThisSnap = rawArgSnaps[1] || null;
    const cbKey = {};
    for (const entry of cbEntries) invokeCronHelper(entry, [elemSnap, { fns: [] }, arrSnap], cbKey, 'deferred', cbThisSnap);
    recordCronIterReturn(method, callNode, elemSnap, cbKey);
  };

  const resolveCronArrayFromElems = (argSnap) => {
    if (argSnap?.indexed?.length) return argSnap.indexed;
    const elems = collectArrayElementSnaps(argSnap?.expr, makeCronSnap, (n) => lookupIndexedList(scopes, n), callReturnIndexed, scopes);
    return elems.length
      ? elems
      : extractArrayLikeObjectElems(argSnap?.expr, makeCronSnap, scopes, callReturnIndexed, argSnap?.props);
  };

  const walkCronArrayFrom = (callNode, rawArgSnaps) => {
    const srcElems = resolveCronArrayFromElems(rawArgSnaps[0]);
    const mapArg = rawArgSnaps[1];
    if (mapArg && !isUndefinedExpr(mapArg.expr)) {
      if (srcElems.length || !isKnownEmptyArrayLikeExpr(rawArgSnaps[0]?.expr)) {
        const elemSnap = srcElems.length
          ? toCleanIndexedSnap(mergeIterableElementSnaps(srcElems))
          : { fns: [], maybeUndefined: true };
        const cbThisSnap = rawArgSnaps[2] || null;
        const cbKey = {};
        for (const entry of (mapArg.fns || [])) invokeCronHelper(entry, [elemSnap, { fns: [] }], cbKey, 'deferred', cbThisSnap);
        recordCronIterReturn('map', callNode, elemSnap, cbKey);
      }
      if (!mapArg.maybeUndefined) return;
    }
    if (srcElems.length && hasInterestingSnap(srcElems)) {
      recordCallReturnIndexed(callReturnIndexed, callNode, boundIndexedOrigins(srcElems.map((s) => toCleanIndexedSnap(s))));
    }
  };

  const invokeCronSortComparator = (fnEntries, elems) => {
    if (!fnEntries?.length || !elems.length) return;
    const elemSnap = toCleanIndexedSnap(mergeIterableElementSnaps(elems));
    const cbKey = {};
    for (const entry of fnEntries) invokeCronHelper(entry, [elemSnap, elemSnap], cbKey, 'deferred');
  };

  const walkCronArrayCopyCall = (callNode, rawArgSnaps, copyRecvElems) => {
    if (isArrayStaticCall(callNode.callee, 'from')) {
      walkCronArrayFrom(callNode, rawArgSnaps);
      return;
    }
    if (isNamedProp(callNode.callee, 'toSorted')) {
      invokeCronSortComparator(rawArgSnaps[0]?.fns, copyRecvElems || []);
    }
    const out = computeArrayCopyOut(callNode.callee, copyRecvElems || [], rawArgSnaps, callNode.arguments, scopes);
    if (out?.length && hasInterestingSnap(out)) {
      recordCallReturnIndexed(callReturnIndexed, callNode, out);
    }
  };

  const recordCronSnapReturn = (callNode, snap) => {
    if (!snap) return;
    if (snap.kind) callReturnKinds.set(callNode, (callReturnKinds.get(callNode) || CRON_NONE) | snap.kind);
    recordCallReturnFns(callReturnFns, callNode, snap.fns);
    recordCallReturnIndexed(callReturnIndexed, callNode, snap.indexed);
    recordCallReturnProps(callReturnIndexed, callNode, snap.props);
  };

  const walkCronArrayAtCall = (callNode, rawArgSnaps, atRecvElems) => {
    recordCronSnapReturn(callNode, resolveArrayAtSnap(atRecvElems, rawArgSnaps));
  };

  const walkCronPopShiftCall = (callNode, popShiftRecv) => {
    if (!popShiftRecv) return;
    const { elems, allowFallback } = resolveReceiverPostArgElems(
      popShiftRecv, scopes, makeCronSnap, (n) => lookupIndexedList(scopes, n), callReturnIndexed,
    );
    const { popped } = computePopShiftOutcome(elems, popShiftRecv.method);
    recordCronSnapReturn(callNode, popped);
    if (applyPopShiftToIndexedTargets(scopes, popShiftRecv, allowFallback)) recordPossibleThrow();
  };

  const walkCronArrayTransformCall = (callNode, transformRecv, rawArgSnaps) => {
    if (!transformRecv) return;
    const { elems, allowFallback } = resolveReceiverPostArgElems(
      transformRecv, scopes, makeCronSnap, (n) => lookupIndexedList(scopes, n), callReturnIndexed,
    );
    if (transformRecv.method === 'sort') invokeCronSortComparator(rawArgSnaps[0]?.fns, elems);
    if (applyArrayTransformToTargets(
      scopes,
      transformRecv,
      (prev) => computeArrayTransformNext(transformRecv.method, prev, rawArgSnaps, callNode.arguments),
      allowFallback,
    )) {
      recordPossibleThrow();
    }
    if (transformRecv.method === 'unshift') return;
    const out = transformRecv.method === 'splice'
      ? computeSpliceOutcome(elems, rawArgSnaps, callNode.arguments).removed
      : computeArrayTransformNext(transformRecv.method, elems, rawArgSnaps, callNode.arguments);
    if (out.length && hasInterestingSnap(out)) {
      recordCallReturnIndexed(callReturnIndexed, callNode, out);
    }
  };

  const walkCronCall = (node) => {
    walk(node.callee);
    const indirectKind = indirectCallKind(node.callee);
    const calleeTarget = indirectKind ? node.callee.object : node.callee;
    const calleeKind = evalCronKind(calleeTarget, scopes, callReturnKinds);
    const calleeEntries = resolveFnNodes(calleeTarget, scopes, callReturnFns, callReturnIndexed);
    const preRecvSnap = !indirectKind && isMemberLike(calleeTarget) ? makeCronSnap(calleeTarget.object) : null;
    const receiverSnap = snapshotCronPromiseReceiver(node.callee);
    const isBindCall = isNamedProp(node.callee, 'bind');
    const bindTargetEntries = isBindCall
      ? resolveFnNodes(node.callee.object, scopes, callReturnFns, callReturnIndexed)
      : [];
    const bindBaseKind = isBindCall ? evalCronKind(node.callee.object, scopes, callReturnKinds) : CRON_NONE;
    const pushReceiver = snapshotArrayPushReceiver(node.callee, scopes, findCronOwnerScope, callReturnIndexed);
    const popShiftRecv = snapshotArrayPopShiftReceiver(
      node.callee, scopes, findCronOwnerScope, callReturnIndexed, makeCronSnap, (n) => lookupIndexedList(scopes, n),
    );
    const transformRecv = snapshotArrayTransformReceiver(
      node.callee, scopes, findCronOwnerScope, callReturnIndexed, makeCronSnap, (n) => lookupIndexedList(scopes, n),
    );
    const copyRecvElems = snapshotArrayCopyElems(
      node.callee, makeCronSnap, (n) => lookupIndexedList(scopes, n), callReturnIndexed, scopes,
    );
    const atRecvElems = snapshotArrayAtElems(
      node.callee, makeCronSnap, (n) => lookupIndexedList(scopes, n), callReturnIndexed, scopes,
    );
    const iterRecv = snapshotArrayIterReceiver(
      node.callee, makeCronSnap, (n) => lookupIndexedList(scopes, n), callReturnIndexed, scopes,
    );
    const beforeOpt = node.type === 'OptionalCallExpression' ? cloneCronScopes(scopes) : null;
    const { rawArgSnaps, effectiveArgSnaps, applyThisSnap } = collectCallArgSnaps(
      node,
      indirectKind,
      walk,
      makeCronCallArgSnap,
      (name) => lookupIndexedList(scopes, name),
      callReturnIndexed,
      scopes,
    );
    const callThisSnap = resolveCallThisSnap(
      calleeTarget, indirectKind, preRecvSnap, rawArgSnaps, applyThisSnap, scopes, callReturnIndexed, makeCronSnap,
    );
    applyCronObjectAssign(node, rawArgSnaps);
    applyCronArrayPush(pushReceiver, rawArgSnaps);
    walkCronPopShiftCall(node, popShiftRecv);
    walkCronArrayTransformCall(node, transformRecv, rawArgSnaps);
    applyCronBindCall(node, rawArgSnaps, bindTargetEntries, bindBaseKind);
    if (cronCallViolatesEtTimezone(calleeKind, effectiveArgSnaps)) {
      recordCronHit(node);
    }
    walkCronHelperCall(node, calleeEntries, effectiveArgSnaps, callThisSnap);
    walkCronArrayIterCall(node, rawArgSnaps, iterRecv);
    walkCronArrayCopyCall(node, rawArgSnaps, copyRecvElems);
    walkCronArrayAtCall(node, rawArgSnaps, atRecvElems);
    const promiseSelectSnap = collectPromiseSelectSnap(
      node, makeCronSnap, (n) => lookupIndexedList(scopes, n), callReturnIndexed, scopes,
    );
    if (promiseSelectSnap) recordCronSnapReturn(node, promiseSelectSnap);
    walkCronPromiseReaction(node, receiverSnap, rawArgSnaps);
    if (beforeOpt) {
      const comb = combineBranches({ scopes: beforeOpt, terminated: false }, { scopes, terminated }, joinCronScopes);
      scopes = comb.scopes;
      terminated = comb.terminated;
    }
  };

  const walkCronObjectExpr = (node) => walkObjectExprIn(
    node,
    walk,
    makeCronSnap,
    scopes,
    callReturnIndexed,
    (gs, rs) => evalCronGetterEntries(gs, rs, false),
  );

  const walkCronMemberExpr = (node) => evalOptionalMemberGetter({
    node,
    walkFn: walk,
    makeSnap: makeCronSnap,
    callIndexedSource: () => callReturnIndexed,
    scopesGet: () => scopes,
    scopesSet: (s, t) => { scopes = s; terminated = t; },
    terminatedGet: () => terminated,
    cloneFn: cloneCronScopes,
    joinFn: joinCronScopes,
    evalGettersFn: evalCronGetterEntries,
  });

  const walkCronArrayExpr = (node) => {
    const snaps = walkAndCollectArgSnaps(
      node.elements,
      walk,
      makeCronSnap,
      (name) => lookupIndexedList(scopes, name),
      callReturnIndexed,
      scopes,
    );
    arrayElementSnaps.set(node, snaps);
  };

  const cronHandlers = {
    ArrayExpression: walkCronArrayExpr,
    ObjectExpression: walkCronObjectExpr,
    MemberExpression: walkCronMemberExpr,
    OptionalMemberExpression: walkCronMemberExpr,
    AwaitExpression: walkCronAwait,
    StaticBlock: walkCronStaticBlock,
    ClassProperty: walkCronClassProp,
    ClassPrivateProperty: walkCronClassProp,
    IfStatement: walkCronIf,
    ConditionalExpression: walkCronIf,
    LogicalExpression: walkCronLogical,
    TryStatement: walkCronTry,
    SwitchStatement: walkCronSwitch,
    DoWhileStatement: walkCronDoWhile,
    BreakStatement: walkCronBreak,
    ContinueStatement: walkCronContinue,
    ReturnStatement: walkCronReturnOrThrow,
    ThrowStatement: walkCronReturnOrThrow,
    LabeledStatement: walkCronLabeled,
    VariableDeclaration: walkCronVarDecl,
    AssignmentExpression: walkCronAssignment,
    CallExpression: walkCronCall,
    OptionalCallExpression: walkCronCall,
  };

  const walk = (node) => {
    if (!node || typeof node !== 'object' || !node.type || node.type === 'ImportDeclaration') return;
    if (FUNC_NODE_TYPES.has(node.type)) { walkCronFunction(node); return; }
    if (SCOPE_BLOCK_TYPES.has(node.type)) { walkCronBlock(node); return; }
    if (cronHandlers[node.type]) { cronHandlers[node.type](node); return; }
    if (LOOP_NODE_TYPES.has(node.type)) { walkCronLoop(node); return; }
    visitChildren(node);
  };

  walk(ast.program);
  return hits;
}

function cloneVirtualEntry(e, depth = 0) {
  if (!e || depth > 3) return null;
  const props = e.props?.size
    ? new Map(Array.from(e.props.entries(), ([k, v]) => [k, cloneVirtualEntry(v, depth + 1)]))
    : null;
  const elements = e.elements
    ? e.elements.map((el) => cloneVirtualEntry(el, depth + 1))
    : null;
  return {
    virtualState: e.virtualState ?? null,
    boolVal: e.boolVal ?? null,
    strVal: e.strVal ?? null,
    fnNode: e.fnNode || null,
    fnDepth: e.fnDepth ?? null,
    objIds: cloneNonEmptySet(e.objIds),
    props,
    elements,
  };
}

function cloneVirtualScopes(scopes) {
  const out = scopes.map((scope) => new Map(
    Array.from(scope.entries(), ([k, v]) => [k, cloneVirtualEntry(v)]),
  ));
  if (scopes.callReturns) out.callReturns = scopes.callReturns;
  if (scopes.hiddenFrames) out.hiddenFrames = cloneVirtualScopes(scopes.hiddenFrames);
  return out;
}

function joinVirtualState(a, b) {
  if (a === b) return a;
  if (a === true || b === true) return true;
  if (a === false && b === false) return false;
  return null;
}

function joinVirtualElements(a, b, depth) {
  if (!a && !b) return null;
  const len = Math.max(a?.length || 0, b?.length || 0);
  if (!len) return [];
  return Array.from({ length: len }, (_, i) => joinVirtualEntries(a?.[i] || null, b?.[i] || null, depth + 1));
}

function joinVirtualEntries(a, b, depth = 0) {
  if (!a || !b || depth > 3) return a ? cloneVirtualEntry(a, depth) : cloneVirtualEntry(b, depth);
  const props = new Map();
  const keys = new Set([...(a.props ? a.props.keys() : []), ...(b.props ? b.props.keys() : [])]);
  for (const k of keys) props.set(k, joinVirtualEntries(a.props?.get(k), b.props?.get(k), depth + 1));
  return {
    virtualState: joinVirtualState(a.virtualState ?? null, b.virtualState ?? null),
    boolVal: a.boolVal === b.boolVal ? a.boolVal : null,
    strVal: a.strVal === b.strVal ? a.strVal : null,
    fnNode: a.fnNode === b.fnNode ? a.fnNode : null,
    fnDepth: a.fnNode === b.fnNode ? (a.fnDepth ?? b.fnDepth ?? null) : null,
    objIds: unionRefSets(a.objIds, b.objIds),
    props: props.size ? props : null,
    elements: joinVirtualElements(a.elements, b.elements, depth),
  };
}

function joinVirtualScopes(a, b) {
  const count = Math.min(a.length, b.length);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const frame = new Map();
    const keys = new Set([...a[i].keys(), ...b[i].keys()]);
    for (const k of keys) frame.set(k, joinVirtualEntries(a[i].get(k), b[i].get(k)));
    out.push(frame);
  }
  if (a.callReturns || b.callReturns) out.callReturns = a.callReturns || b.callReturns;
  if (a.hiddenFrames && b.hiddenFrames) out.hiddenFrames = joinVirtualScopes(a.hiddenFrames, b.hiddenFrames);
  else if (a.hiddenFrames || b.hiddenFrames) out.hiddenFrames = cloneVirtualScopes(a.hiddenFrames || b.hiddenFrames);
  return out;
}

function lookupVirtualEntry(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) return scopes[i].get(name);
  }
  return null;
}

function findVirtualScopeForName(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) return scopes[i];
  }
  return scopes[0];
}

function evalObjectVirtualGetMethod(prop, scopes, depth) {
  if (prop.kind !== 'get' || prop.body?.type !== 'BlockStatement') return null;
  const stmts = prop.body.body || [];
  if (stmts.length === 1 && stmts[0]?.type === 'ReturnStatement') {
    const v = evalStaticVirtualValue(stmts[0].argument, scopes, depth + 1);
    return v !== null ? v : false;
  }
  return null;
}

function evalTemplateTruthiness(cur) {
  const quasis = cur.quasis || [];
  if (quasis.some((q) => Boolean(q.value?.cooked ?? q.value?.raw))) return true;
  return (cur.expressions || []).length ? null : false;
}

function evalBigIntTruthiness(raw) {
  try { return BigInt(raw) !== 0n; } catch { return null; }
}

const ALWAYS_TRUTHY_LIT_TYPES = new Set([
  'RegExpLiteral', 'ObjectExpression', 'ArrayExpression', 'FunctionExpression', 'ArrowFunctionExpression', 'ClassExpression',
]);

function evalLiteralTruthiness(cur) {
  if (cur.type === 'BooleanLiteral') return cur.value;
  if (cur.type === 'StringLiteral') return cur.value.length > 0;
  if (cur.type === 'NumericLiteral') return cur.value !== 0 && !Number.isNaN(cur.value);
  if (cur.type === 'BigIntLiteral') return evalBigIntTruthiness(cur.value);
  if (cur.type === 'NullLiteral') return false;
  if (cur.type === 'TemplateLiteral') return evalTemplateTruthiness(cur);
  if (ALWAYS_TRUTHY_LIT_TYPES.has(cur.type)) return true;
  if (cur.type === 'Identifier' && (cur.name === 'undefined' || cur.name === 'NaN')) return false;
  if (cur.type === 'Identifier' && cur.name === 'Infinity') return true;
  return null;
}

function evalUnaryTruthiness(cur, scopes, depth) {
  const arg = cur.argument;
  if (!arg) return null;
  if (cur.operator === '!') {
    const inner = evalStaticVirtualValue(arg, scopes, depth + 1);
    return inner !== null ? !inner : null;
  }
  if (cur.operator === 'void') return false;
  if (cur.operator === 'typeof') return true;
  if ((cur.operator === '+' || cur.operator === '-') && arg.type === 'NumericLiteral') return arg.value !== 0;
  if (cur.operator === '~' && arg.type === 'NumericLiteral') return (~arg.value) !== 0;
  return null;
}

const KNOWN_NON_NULLISH_VIRTUAL_TYPES = new Set([
  'BooleanLiteral', 'StringLiteral', 'NumericLiteral', 'BigIntLiteral', 'TemplateLiteral', ...ALWAYS_TRUTHY_LIT_TYPES,
]);

function isKnownNonNullishVirtual(cur, scopes) {
  if (!cur) return false;
  if (KNOWN_NON_NULLISH_VIRTUAL_TYPES.has(cur.type)) return true;
  if (cur.type === 'Identifier' && (cur.name === 'NaN' || cur.name === 'Infinity')) return true;
  if (cur.type === 'UnaryExpression' && cur.operator !== 'void' && cur.operator !== 'delete') return true;
  if (cur.type !== 'Identifier') return false;
  const e = lookupVirtualEntry(scopes, cur.name);
  if (!e) return false;
  return [e.boolVal, e.virtualState, e.strVal].some((v) => v !== null) || Boolean(e.props?.size || e.elements?.length);
}

function evalNullishTruthiness(cur, leftBool, scopes, depth) {
  const leftCur = unwrapPromisePassthrough(cur.left);
  if (!leftCur || leftCur.type === 'NullLiteral' || isUndefinedExpr(leftCur)) {
    return evalStaticVirtualValue(cur.right, scopes, depth + 1);
  }
  if (isKnownNonNullishVirtual(leftCur, scopes)) return leftBool;
  const rightBool = evalStaticVirtualValue(cur.right, scopes, depth + 1);
  return leftBool !== null && leftBool === rightBool ? leftBool : null;
}

function evalLogicalTruthiness(cur, scopes, depth) {
  const leftBool = evalStaticVirtualValue(cur.left, scopes, depth + 1);
  if (cur.operator === '||') {
    if (leftBool === true) return true;
    const rightBool = evalStaticVirtualValue(cur.right, scopes, depth + 1);
    return leftBool === false ? rightBool : (rightBool === true ? true : null);
  }
  if (cur.operator === '&&') {
    if (leftBool === false) return false;
    const rightBool = evalStaticVirtualValue(cur.right, scopes, depth + 1);
    return leftBool === true ? rightBool : (rightBool === false ? false : null);
  }
  if (cur.operator === '??') return evalNullishTruthiness(cur, leftBool, scopes, depth);
  return null;
}

function evalConditionalTruthiness(cur, scopes, depth) {
  const testBool = evalStaticVirtualValue(cur.test, scopes, depth + 1);
  if (testBool === true) return evalStaticVirtualValue(cur.consequent, scopes, depth + 1);
  if (testBool === false) return evalStaticVirtualValue(cur.alternate, scopes, depth + 1);
  const a = evalStaticVirtualValue(cur.consequent, scopes, depth + 1);
  const b = evalStaticVirtualValue(cur.alternate, scopes, depth + 1);
  return a !== null && a === b ? a : null;
}

function evalMemberVirtualPropField(cur, field, scopes, depth) {
  const obj = evalVirtualBinding(cur.object, scopes, depth + 1);
  const idx = staticArrayIndex(cur);
  if (idx >= 0 && obj?.elements) return obj.elements[idx]?.[field] ?? null;
  const key = memberPropName(cur);
  return key ? (obj?.props?.get(key)?.[field] ?? null) : null;
}

function evalStaticVirtualValue(valNode, scopes = [], depth = 0) {
  if (!valNode || depth > 8) return null;
  const cur = unwrapPromisePassthrough(valNode);
  if (!cur) return null;
  const lit = evalLiteralTruthiness(cur);
  if (lit !== null) return lit;
  if (cur.type === 'UnaryExpression') return evalUnaryTruthiness(cur, scopes, depth);
  if (cur.type === 'LogicalExpression') return evalLogicalTruthiness(cur, scopes, depth);
  if (cur.type === 'ConditionalExpression') return evalConditionalTruthiness(cur, scopes, depth);
  if (cur.type === 'Identifier') return lookupVirtualEntry(scopes, cur.name)?.boolVal ?? null;
  if (isCallLike(cur) && scopes.callReturns?.has(cur)) return scopes.callReturns.get(cur)?.boolVal ?? null;
  if (isMemberLike(cur)) return evalMemberVirtualPropField(cur, 'boolVal', scopes, depth);
  return null;
}

function evalVirtualObjExprState(expr, scopes, depth) {
  let state = null;
  for (const prop of expr.properties || []) {
    if (prop.type === 'SpreadElement') {
      const sub = evalVirtualOptionState(prop.argument, scopes, depth + 1);
      if (sub !== null) state = sub;
    } else if (prop.type === 'ObjectProperty' && propKeyName(prop) === 'virtual') {
      const v = evalStaticVirtualValue(prop.value, scopes, depth + 1);
      state = v !== null ? v : false;
    } else if (prop.type === 'ObjectMethod' && propKeyName(prop) === 'virtual') {
      state = prop.kind === 'get' ? (evalObjectVirtualGetMethod(prop, scopes, depth + 1) ?? false) : false;
    }
  }
  return state;
}

function evalAssignVirtualState(cur, scopes, depth) {
  let state = null;
  for (const arg of cur.arguments || []) {
    const sub = evalVirtualOptionState(arg, scopes, depth + 1);
    if (sub !== null) state = sub;
  }
  return state;
}

function evalLogicalVirtualState(cur, scopes, depth) {
  if (cur.operator === '&&') return evalVirtualOptionState(cur.right, scopes, depth + 1);
  if (cur.operator === '||' || cur.operator === '??') {
    return joinVirtualState(
      evalVirtualOptionState(cur.left, scopes, depth + 1),
      evalVirtualOptionState(cur.right, scopes, depth + 1),
    );
  }
  return null;
}

function evalVirtualOptionState(expr, scopes = [], depth = 0) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur || depth > 8) return null;
  if (cur.type === 'Identifier') return lookupVirtualEntry(scopes, cur.name)?.virtualState ?? null;
  if (isCallLike(cur) && scopes.callReturns?.has(cur)) return scopes.callReturns.get(cur)?.virtualState ?? null;
  if (isMemberLike(cur)) return evalMemberVirtualPropField(cur, 'virtualState', scopes, depth);
  if (cur.type === 'ObjectExpression') return evalVirtualObjExprState(cur, scopes, depth);
  if (isCallLike(cur) && isObjectAssignCallee(cur.callee)) return evalAssignVirtualState(cur, scopes, depth);
  if (cur.type === 'ConditionalExpression') {
    return joinVirtualState(
      evalVirtualOptionState(cur.consequent, scopes, depth + 1),
      evalVirtualOptionState(cur.alternate, scopes, depth + 1),
    );
  }
  if (cur.type === 'LogicalExpression') return evalLogicalVirtualState(cur, scopes, depth);
  return null;
}

function mergeVirtualPropsInto(dst, expr, scopes, depth, allocObjId) {
  const sub = evalVirtualBinding(expr, scopes, depth + 1, allocObjId)?.props;
  if (!sub?.size) return;
  for (const [k, v] of sub.entries()) dst.set(k, v);
}

function collectVirtualProps(expr, scopes, depth, allocObjId = null) {
  if (!expr || depth > 3) return null;
  const props = new Map();
  if (expr.type === 'ObjectExpression') {
    for (const prop of expr.properties || []) {
      if (prop.type === 'SpreadElement') mergeVirtualPropsInto(props, prop.argument, scopes, depth, allocObjId);
      else if (prop.type === 'ObjectProperty') {
        const k = propKeyName(prop);
        if (k) props.set(k, evalVirtualBinding(prop.value, scopes, depth + 1, allocObjId));
      } else if (prop.type === 'ObjectMethod' && prop.kind === 'method') {
        const k = propKeyName(prop);
        if (k) props.set(k, { virtualState: null, boolVal: true, strVal: null, fnNode: prop, fnDepth: scopes.length || 1, objIds: null, props: null });
      }
    }
  } else if (isCallLike(expr) && isObjectAssignCallee(expr.callee)) {
    for (const arg of expr.arguments || []) mergeVirtualPropsInto(props, arg, scopes, depth, allocObjId);
  }
  return props.size ? props : null;
}

function resolveVirtualObjIds(cur, scopes, depth, allocObjId) {
  if (isCallLike(cur) && isObjectAssignCallee(cur.callee) && cur.arguments?.[0]) {
    const baseIds = evalVirtualBinding(cur.arguments[0], scopes, depth + 1, allocObjId)?.objIds;
    if (baseIds?.size) return cloneNonEmptySet(baseIds);
    return allocObjId ? new Set([allocObjId()]) : null;
  }
  if (cur.type === 'ObjectExpression' && allocObjId) return new Set([allocObjId()]);
  return null;
}

function collectVirtualElements(elements, scopes, depth, allocObjId = null) {
  if (!elements || depth > 3) return null;
  const out = [];
  for (const el of elements) {
    if (!el) { out.push(null); continue; }
    if (el.type === 'SpreadElement') {
      const spreadElems = evalVirtualBinding(el.argument, scopes, depth + 1, allocObjId)?.elements;
      if (spreadElems) for (const sub of spreadElems) out.push(cloneVirtualEntry(sub, depth + 1));
      continue;
    }
    out.push(evalVirtualBinding(el, scopes, depth + 1, allocObjId));
  }
  return out;
}

function evalVirtualMemberOrBranchBinding(cur, scopes, depth, allocObjId) {
  if (isCallLike(cur) && scopes.callReturns?.has(cur)) return cloneVirtualEntry(scopes.callReturns.get(cur));
  if (isMemberLike(cur)) {
    const obj = evalVirtualBinding(cur.object, scopes, depth + 1, allocObjId);
    const idx = staticArrayIndex(cur);
    if (idx >= 0 && obj?.elements) return obj.elements[idx] || null;
    const key = memberPropName(cur);
    return key ? (obj?.props?.get(key) || null) : null;
  }
  if (cur.type === 'ConditionalExpression') {
    return joinVirtualEntries(
      evalVirtualBinding(cur.consequent, scopes, depth + 1, allocObjId),
      evalVirtualBinding(cur.alternate, scopes, depth + 1, allocObjId),
      depth,
    );
  }
  if (cur.type === 'LogicalExpression' && (cur.operator === '||' || cur.operator === '??')) {
    return joinVirtualEntries(
      evalVirtualBinding(cur.left, scopes, depth + 1, allocObjId),
      evalVirtualBinding(cur.right, scopes, depth + 1, allocObjId),
      depth,
    );
  }
  return undefined;
}

function evalVirtualBinding(expr, scopes, depth = 0, allocObjId = null) {
  const cur = unwrapPromisePassthrough(expr);
  if (!cur || depth > 4 || isUndefinedExpr(cur)) return null;
  if (cur.type === 'Identifier') return lookupVirtualEntry(scopes, cur.name);
  if (FUNC_NODE_TYPES.has(cur.type)) {
    return { virtualState: null, boolVal: true, strVal: null, fnNode: cur, fnDepth: scopes.length || 1, objIds: null, props: null };
  }
  if (cur.type === 'ArrayExpression') {
    return {
      virtualState: null,
      boolVal: true,
      strVal: null,
      objIds: null,
      props: null,
      elements: collectVirtualElements(cur.elements, scopes, depth, allocObjId),
    };
  }
  const indirect = evalVirtualMemberOrBranchBinding(cur, scopes, depth, allocObjId);
  if (indirect !== undefined) return indirect;
  return {
    virtualState: evalVirtualOptionState(cur, scopes, depth),
    boolVal: evalStaticVirtualValue(cur, scopes, depth),
    strVal: staticStringValue(cur),
    objIds: resolveVirtualObjIds(cur, scopes, depth, allocObjId),
    props: collectVirtualProps(cur, scopes, depth, allocObjId),
  };
}

function hasTruthyVirtualOption(optsNode, scopes = []) {
  return evalVirtualOptionState(optsNode, scopes) === true;
}

function extractVirtualPatternPropValue(key, rhsEntry) {
  const sub = rhsEntry?.props?.get(key) || null;
  if (sub || key !== 'virtual') return sub;
  const state = rhsEntry?.virtualState;
  return state !== null && state !== undefined
    ? { virtualState: null, boolVal: state, strVal: null, objIds: null, props: null }
    : null;
}

function mutateVirtualEntryNestedProps(entry, targetIds, mutateFn) {
  if (!entry?.props?.size) return null;
  let nextProps = null;
  for (const [pk, pv] of entry.props.entries()) {
    if (!setsIntersect(pv?.objIds, targetIds)) continue;
    if (!nextProps) nextProps = new Map(entry.props);
    const isExact = targetIds.size === 1 && pv.objIds.size === 1;
    nextProps.set(pk, mutateFn(pv, isExact));
  }
  return nextProps ? { ...entry, props: nextProps } : null;
}

function mutateAliasedVirtualFrames(frames, targetIds, mutateFn) {
  let mutated = false;
  for (const scope of frames || []) {
    for (const [k, entry] of Array.from(scope.entries())) {
      let cur = entry;
      if (setsIntersect(cur?.objIds, targetIds)) {
        cur = mutateFn(cur, targetIds.size === 1 && cur.objIds.size === 1);
        scope.set(k, cur);
        mutated = true;
      }
      const nested = mutateVirtualEntryNestedProps(cur, targetIds, mutateFn);
      if (nested) { scope.set(k, nested); mutated = true; }
    }
  }
  return mutated;
}

function mutateAliasedVirtualEntries(scopes, targetIds, mutateFn) {
  if (!targetIds?.size) return false;
  const mainMut = mutateAliasedVirtualFrames(scopes, targetIds, mutateFn);
  const hiddenMut = mutateAliasedVirtualFrames(scopes.hiddenFrames, targetIds, mutateFn);
  return mainMut || hiddenMut;
}

function reassembleCallerScopes(finalOuter, callerScopes, lexDepth) {
  if (!finalOuter) return callerScopes;
  if (lexDepth >= callerScopes.length) return finalOuter;
  const tailCount = callerScopes.length - lexDepth;
  const hidden = finalOuter.hiddenFrames || [];
  const restoredTail = hidden.slice(0, tailCount);
  const tail = restoredTail.length === tailCount
    ? restoredTail
    : cloneVirtualScopes(callerScopes.slice(lexDepth));
  const out = [...finalOuter.slice(0, lexDepth), ...tail];
  if (finalOuter.callReturns) out.callReturns = finalOuter.callReturns;
  const remainingHidden = hidden.slice(tailCount);
  if (remainingHidden.length) out.hiddenFrames = remainingHidden;
  return out;
}

function findVirtualEntryByObjIds(frames, targetIds) {
  if (!targetIds?.size) return null;
  for (let i = (frames?.length || 0) - 1; i >= 0; i -= 1) {
    for (const entry of frames[i].values()) {
      if (entry?.objIds?.size === 1 && targetIds.size === 1 && setsIntersect(entry.objIds, targetIds)) {
        return entry;
      }
    }
  }
  return null;
}

function refreshVirtualEntryFromScopes(entry, scopes) {
  if (!entry?.objIds?.size) return entry;
  const updated = findVirtualEntryByObjIds(scopes, entry.objIds)
    || findVirtualEntryByObjIds(scopes?.hiddenFrames, entry.objIds);
  return updated ? cloneVirtualEntry(updated) : entry;
}

function updateVirtualMemberBinding(left, right, scopes, allocObjId = null) {
  const key = memberPropName(left);
  if (!key || !left.object) return;
  const targetEntry = evalVirtualBinding(left.object, scopes, 0, allocObjId);
  const rhsEntry = evalVirtualBinding(right, scopes, 0, allocObjId);
  const nextState = key === 'virtual' ? (evalStaticVirtualValue(right, scopes) ?? false) : null;
  const applyMut = (entry, isExact) => {
    const next = cloneVirtualEntry(entry) || { virtualState: null, boolVal: null, strVal: null, objIds: null, props: null };
    if (key === 'virtual') next.virtualState = isExact ? nextState : joinVirtualState(next.virtualState, nextState);
    if (!next.props) next.props = new Map();
    const prevProp = next.props.get(key);
    next.props.set(key, isExact ? cloneVirtualEntry(rhsEntry) : joinVirtualEntries(prevProp, rhsEntry));
    return next;
  };
  if (mutateAliasedVirtualEntries(scopes, targetEntry?.objIds, applyMut)) return;
  if (left.object?.type !== 'Identifier') return;
  const owner = findVirtualScopeForName(scopes, left.object.name);
  owner.set(left.object.name, applyMut(owner.get(left.object.name), true));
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

function applyVirtualAssignChanges(next, assignState, assignProps, isExact) {
  if (assignState !== null) next.virtualState = isExact ? assignState : joinVirtualState(next.virtualState, assignState);
  if (!assignProps?.size) return next;
  if (!next.props) next.props = new Map();
  for (const [k, v] of assignProps.entries()) {
    next.props.set(k, isExact ? cloneVirtualEntry(v) : joinVirtualEntries(next.props.get(k), v));
  }
  return next;
}

function applyVirtualObjectAssign(callNode, scopes, allocObjId = null) {
  if (!isObjectAssignCallee(callNode.callee)) return;
  const target = callNode.arguments?.[0];
  if (!target) return;
  const targetEntry = evalVirtualBinding(target, scopes, 0, allocObjId);
  let assignState = null;
  const assignProps = new Map();
  for (const arg of callNode.arguments.slice(1)) {
    const subState = evalVirtualOptionState(arg, scopes);
    if (subState !== null) assignState = subState;
    const subProps = evalVirtualBinding(arg, scopes, 0, allocObjId)?.props;
    if (subProps?.size) for (const [k, v] of subProps.entries()) assignProps.set(k, v);
  }
  const applyMut = (entry, isExact) => applyVirtualAssignChanges(
    cloneVirtualEntry(entry) || { virtualState: null, boolVal: null, strVal: null, objIds: null, props: null },
    assignState,
    assignProps,
    isExact,
  );
  if (mutateAliasedVirtualEntries(scopes, targetEntry?.objIds, applyMut)) return;
  if (target.type !== 'Identifier') return;
  const owner = findVirtualScopeForName(scopes, target.name);
  owner.set(target.name, applyMut(owner.get(target.name), true));
}

function deleteVirtualMemberBinding(memberNode, scopes, allocObjId = null) {
  const key = memberPropName(memberNode);
  if (!key || !memberNode.object) return;
  const targetEntry = evalVirtualBinding(memberNode.object, scopes, 0, allocObjId);
  const applyDel = (entry, isExact) => {
    if (!entry) return entry;
    const next = cloneVirtualEntry(entry);
    if (key === 'virtual') next.virtualState = isExact ? false : joinVirtualState(next.virtualState, false);
    if (next.props && isExact) next.props.delete(key);
    return next;
  };
  if (mutateAliasedVirtualEntries(scopes, targetEntry?.objIds, applyDel)) return;
  if (memberNode.object?.type !== 'Identifier') return;
  const owner = findVirtualScopeForName(scopes, memberNode.object.name);
  owner.set(memberNode.object.name, applyDel(owner.get(memberNode.object.name), true));
}

function hoistVirtualFunctions(stmts, scope, fnDepth = 1) {
  for (const stmt of stmts || []) {
    if (stmt?.type === 'FunctionDeclaration' && stmt.id?.name) {
      scope.set(stmt.id.name, { virtualState: null, boolVal: null, strVal: null, fnNode: stmt, fnDepth, objIds: null, props: null });
    }
  }
}

function shadowVirtualParamNames(params, fnScope) {
  for (const param of params || []) {
    for (const name of collectPatternIdentifiers(param)) fnScope.set(name, null);
  }
}

function buildVirtualRestEntry(supplied, excludedKeys, allocObjId) {
  if (!supplied) return null;
  let restProps = null;
  if (supplied.props?.size) {
    restProps = new Map();
    for (const [k, v] of supplied.props.entries()) {
      if (!excludedKeys.has(k)) restProps.set(k, cloneVirtualEntry(v));
    }
    if (!restProps.size) restProps = null;
  }
  let restVirtualState = null;
  if (!excludedKeys.has('virtual')) {
    restVirtualState = restProps?.has('virtual') ? (restProps.get('virtual')?.boolVal ?? null) : (supplied.virtualState ?? null);
  }
  if (restVirtualState === null && !restProps) return null;
  return {
    virtualState: restVirtualState,
    boolVal: true,
    strVal: null,
    objIds: allocObjId ? new Set([allocObjId()]) : null,
    props: restProps,
  };
}

const VIRTUAL_WRAPPER_HOOKS = new Set(['beforeEach', 'beforeAll']);

function checkVirtualMocksInSource(file, src, resolver = moduleExistsOnDisk) {
  if (!VIRTUAL_OPT_PRECHECK_RX.test(src) || !src.includes('jest')) return [];
  const ast = parseAst(src, file);
  if (!ast) return matchLines(src, /\bvirtual\s*:\s*true\b/).map((h) => ({ ...h, spec: '<unparsed>' }));
  const lines = src.split('\n');
  const hits = [];
  const seenLines = new Set();
  const activeVirtualFns = new Set();
  let nextObjId = 1;
  const allocObjId = () => { const id = nextObjId; nextObjId += 1; return id; };
  const awaitedCalls = new WeakSet();
  const callReturnEntries = new WeakMap();
  let scopes = [new Map()];
  scopes.callReturns = callReturnEntries;
  const fnScopeIdxStack = [0];
  let virtualReturnCollector = null;
  let terminated = false;
  let suspended = false;
  let jump = null;
  let pendingLabel = null;
  let controlFrames = [];
  let finallyTraps = [];

  const isFlowStopped = () => terminated || suspended || Boolean(jump);

  const visitChildren = (node) => {
    for (const key of Object.keys(node)) {
      if (SKIP_AST_KEYS.has(key)) continue;
      const val = node[key];
      if (!val || typeof val !== 'object') continue;
      if (Array.isArray(val)) val.forEach((c) => walk(c));
      else if (val.type) walk(val);
    }
  };

  const walkStmtList = (stmts) => {
    for (const stmt of stmts || []) {
      walk(stmt);
      if (isFlowStopped()) break;
    }
  };

  const sliceOuterVirtualScopes = (stack, baseLen) => {
    const out = cloneVirtualScopes(stack.slice(0, baseLen));
    out.callReturns = callReturnEntries;
    if (stack.hiddenFrames) out.hiddenFrames = cloneVirtualScopes(stack.hiddenFrames);
    return out;
  };

  const joinVirtualExitList = (list) => {
    let acc = null;
    for (const item of list) {
      if (!item) continue;
      acc = acc ? joinVirtualScopes(acc, item) : item;
    }
    return acc;
  };

  const captureSuspendSnapshot = () => {
    if (!virtualReturnCollector?.isUnawaitedAsync) return;
    const targetLen = virtualReturnCollector.captureLen || virtualReturnCollector.baseLen;
    const snap = sliceOuterVirtualScopes(scopes, targetLen);
    virtualReturnCollector.suspendExits = joinVirtualExitList([virtualReturnCollector.suspendExits, snap]);
  };

  const recordCollectorExit = (collector, retEntry, curScopes) => {
    if (retEntry) {
      collector.entry = collector.entry
        ? joinVirtualEntries(collector.entry, retEntry)
        : cloneVirtualEntry(retEntry);
    }
    const targetLen = collector.captureLen || collector.baseLen;
    const snap = sliceOuterVirtualScopes(curScopes, targetLen);
    if (collector.captureLen) collector.fullExitScopes = joinVirtualExitList([collector.fullExitScopes, snap]);
    else collector.exitScopes = joinVirtualExitList([collector.exitScopes, snap]);
  };

  const findControlFrame = (kind, label) => {
    for (let idx = controlFrames.length - 1; idx >= 0; idx -= 1) {
      const frame = controlFrames[idx];
      if (kind === 'continue' && frame.isSwitch) continue;
      if (!label || frame.label === label) return { frame, idx };
    }
    return null;
  };

  const deliverControlExit = (targetFrame, targetIdx, kind, curScopes) => {
    const trap = finallyTraps[finallyTraps.length - 1];
    if (trap && trap.frameDepth > targetIdx) {
      trap.pendingJumps.push({
        targetFrame,
        targetIdx,
        kind,
        fullScopes: sliceOuterVirtualScopes(curScopes, trap.enclosingLen),
      });
      return;
    }
    const snap = sliceOuterVirtualScopes(curScopes, targetFrame.baseLen);
    if (kind === 'continue') targetFrame.continueExits = joinVirtualExitList([targetFrame.continueExits, snap]);
    else targetFrame.breakExits = joinVirtualExitList([targetFrame.breakExits, snap]);
  };

  const walkBranchWithStatus = (node, startScopes) => {
    const saved = scopes;
    const savedTerm = terminated;
    const savedSusp = suspended;
    const savedJump = jump;
    scopes = startScopes;
    terminated = false;
    suspended = false;
    jump = null;
    try { walk(node); return { scopes, terminated, suspended, jump }; } finally {
      scopes = saved; terminated = savedTerm; suspended = savedSusp; jump = savedJump;
    }
  };

  const walkBranch = (node, startScopes) => walkBranchWithStatus(node, startScopes).scopes;

  const combineVirtualBranches = (a, b) => {
    if (a.terminated && b.terminated) return { scopes: a.scopes, terminated: true, suspended: false, jump: null };
    const doneA = a.terminated || a.suspended || Boolean(a.jump);
    const doneB = b.terminated || b.suspended || Boolean(b.jump);
    if (doneA && doneB) {
      if (a.jump || b.jump) return { scopes: a.scopes, terminated: false, suspended: false, jump: a.jump || b.jump };
      return { scopes: a.suspended ? a.scopes : b.scopes, terminated: false, suspended: true, jump: null };
    }
    if (doneA) return { scopes: b.scopes, terminated: false, suspended: false, jump: null };
    if (doneB) return { scopes: a.scopes, terminated: false, suspended: false, jump: null };
    return { scopes: joinVirtualScopes(a.scopes, b.scopes), terminated: false, suspended: false, jump: null };
  };

  const recordVirtualHit = (node, spec) => {
    const line = node.loc?.start?.line || 1;
    if (seenLines.has(line)) return;
    seenLines.add(line);
    hits.push({ line, spec, excerpt: lineExcerpt(lines, line) });
  };

  let bindVirtualPattern;

  const bindVirtualObjPattern = (pattern, supplied, assignName) => {
    const excludedKeys = new Set();
    for (const prop of pattern.properties || []) {
      if (prop.type === 'RestElement') {
        const restEntry = buildVirtualRestEntry(supplied, excludedKeys, allocObjId);
        bindVirtualPattern(prop.argument, restEntry, !restEntry, assignName);
        continue;
      }
      if (prop.type !== 'ObjectProperty') continue;
      if (prop.computed && prop.key) walk(prop.key);
      const key = propKeyName(prop);
      if (!key) continue;
      excludedKeys.add(key);
      const sub = extractVirtualPatternPropValue(key, supplied);
      bindVirtualPattern(prop.value, sub, !sub, assignName);
    }
  };

  const bindVirtualArrayPattern = (pattern, supplied, assignName) => {
    const elems = supplied?.elements || null;
    (pattern.elements || []).forEach((el, idx) => {
      if (!el) return;
      if (el.type === 'RestElement') {
        const tail = elems ? elems.slice(idx).map((e) => cloneVirtualEntry(e)) : null;
        const restEntry = tail?.length
          ? { virtualState: null, boolVal: true, strVal: null, objIds: null, props: null, elements: tail }
          : null;
        bindVirtualPattern(el.argument, restEntry, !restEntry, assignName);
        return;
      }
      const sub = elems?.[idx] || null;
      bindVirtualPattern(el, sub, !sub, assignName);
    });
  };

  bindVirtualPattern = (pattern, supplied, isMissingOrUndef, assignName) => {
    if (!pattern) return;
    if (pattern.type === 'AssignmentPattern') {
      let val = supplied;
      if (isMissingOrUndef) {
        if (pattern.right) walk(pattern.right);
        val = pattern.right ? evalVirtualBinding(pattern.right, scopes, 0, allocObjId) : null;
      }
      bindVirtualPattern(pattern.left, val, false, assignName);
      return;
    }
    if (pattern.type === 'Identifier') { assignName(pattern.name, cloneVirtualEntry(supplied)); return; }
    if (pattern.type === 'ObjectPattern') { bindVirtualObjPattern(pattern, supplied, assignName); return; }
    if (pattern.type === 'ArrayPattern') { bindVirtualArrayPattern(pattern, supplied, assignName); return; }
    for (const name of collectPatternIdentifiers(pattern)) assignName(name, null);
  };

  const buildExecVirtualScopes = (callerScopes, lexDepth) => {
    const execScopes = cloneVirtualScopes(callerScopes.slice(0, lexDepth));
    const hidden = [
      ...cloneVirtualScopes(callerScopes.slice(lexDepth)),
      ...(callerScopes.hiddenFrames ? cloneVirtualScopes(callerScopes.hiddenFrames) : []),
    ];
    if (hidden.length) execScopes.hiddenFrames = hidden;
    return execScopes;
  };

  const expandVirtualCallArgs = (callArgs, curScopes) => {
    const out = [];
    for (const arg of callArgs || []) {
      if (arg?.type === 'SpreadElement') {
        const spread = evalVirtualBinding(arg.argument, curScopes, 0, allocObjId);
        if (!spread?.elements) break;
        for (const el of spread.elements) out.push({ entry: el || null, isMissingOrUndef: !el });
        continue;
      }
      const isMissingOrUndef = !arg || isUndefinedExpr(arg);
      out.push({
        entry: isMissingOrUndef ? null : evalVirtualBinding(arg, curScopes, 0, allocObjId),
        isMissingOrUndef,
      });
    }
    return out;
  };

  const bindVirtualCallParams = (fnNode, expandedArgs, fnScope) => {
    const assignFn = (name, val) => fnScope.set(name, val);
    (fnNode.params || []).forEach((p, idx) => {
      if (p?.type === 'RestElement') {
        const elements = expandedArgs.slice(idx).map((a) => cloneVirtualEntry(a.entry));
        const restEntry = { virtualState: null, boolVal: true, strVal: null, objIds: null, props: null, elements };
        bindVirtualPattern(p.argument, restEntry, false, assignFn);
        return;
      }
      const slot = expandedArgs[idx];
      const isMissingOrUndef = !slot || slot.isMissingOrUndef;
      bindVirtualPattern(p, isMissingOrUndef ? null : (slot.entry || null), isMissingOrUndef, assignFn);
    });
  };

  const evalVirtualFnBody = (fnNode, expandedArgs, fnScope, lexDepth, isUnawaitedAsync) => {
    bindVirtualCallParams(fnNode, expandedArgs, fnScope);
    if (fnNode.async && !isUnawaitedAsync && fnNode.body.type !== 'BlockStatement') {
      markAwaitedCalls(fnNode.body, awaitedCalls);
    }
    walk(fnNode.body);
    if (!isFlowStopped() && fnNode.body.type !== 'BlockStatement') {
      virtualReturnCollector.entry = cloneVirtualEntry(evalVirtualBinding(fnNode.body, scopes, 0, allocObjId));
    }
    const fallthrough = isFlowStopped() ? null : sliceOuterVirtualScopes(scopes, lexDepth);
    return joinVirtualExitList([virtualReturnCollector.suspendExits, virtualReturnCollector.exitScopes, fallthrough]);
  };

  const resolveVirtualIterableElements = (rightNode, curScopes) => {
    const rhs = evalVirtualBinding(rightNode, curScopes, 0, allocObjId);
    if (rhs?.elements) return rhs.elements;
    if (isNamedProp(rightNode?.callee, 'values') && rightNode.callee?.object?.name === 'Object' && rightNode.arguments?.[0]) {
      const objEntry = evalVirtualBinding(rightNode.arguments[0], curScopes, 0, allocObjId);
      if (objEntry?.props?.size) return Array.from(objEntry.props.values());
    }
    return null;
  };

  const invokeVirtualFnWithArgs = (fnNode, expandedArgs, callNode = null, fnDepth = null, forceAwaited = false) => {
    if (!fnNode?.body || fnNode.generator || activeVirtualFns.has(fnNode)) return null;
    activeVirtualFns.add(fnNode);
    const callerScopes = scopes;
    const lexDepth = Math.min(fnDepth || callerScopes.length, callerScopes.length);
    const isUnawaitedAsync = Boolean(fnNode.async && !forceAwaited && (!callNode || !awaitedCalls.has(callNode)));
    scopes = buildExecVirtualScopes(callerScopes, lexDepth);
    const fnScope = new Map();
    scopes.push(fnScope);
    fnScopeIdxStack.push(scopes.length - 1);
    const savedRet = virtualReturnCollector;
    const savedTerm = terminated;
    const savedSusp = suspended;
    const savedJump = jump;
    const savedLabel = pendingLabel;
    const savedCtrl = controlFrames;
    const savedTraps = finallyTraps;
    const collector = { entry: null, exitScopes: null, suspendExits: null, baseLen: lexDepth, fnNode, isUnawaitedAsync };
    virtualReturnCollector = collector;
    terminated = false;
    suspended = false;
    jump = null;
    pendingLabel = null;
    controlFrames = [];
    finallyTraps = [];
    let finalOuter = null;
    let retEntry = null;
    try {
      finalOuter = evalVirtualFnBody(fnNode, expandedArgs, fnScope, lexDepth, isUnawaitedAsync);
      if (!isUnawaitedAsync && collector.entry) {
        retEntry = cloneVirtualEntry(collector.entry);
        if (callNode) callReturnEntries.set(callNode, cloneVirtualEntry(retEntry));
      }
    } finally {
      virtualReturnCollector = savedRet;
      terminated = savedTerm;
      suspended = savedSusp;
      jump = savedJump;
      pendingLabel = savedLabel;
      controlFrames = savedCtrl;
      finallyTraps = savedTraps;
      fnScopeIdxStack.pop();
      activeVirtualFns.delete(fnNode);
    }
    scopes = reassembleCallerScopes(finalOuter, callerScopes, lexDepth);
    return retEntry;
  };

  const invokeVirtualFn = (fnNode, callArgs, callNode = null, fnDepth = null, forceAwaited = false) => (
    invokeVirtualFnWithArgs(fnNode, expandVirtualCallArgs(callArgs, scopes), callNode, fnDepth, forceAwaited)
  );

  const VIRTUAL_ARRAY_ITERATORS = new Set([
    'forEach', 'map', 'flatMap', 'filter', 'some', 'every', 'find', 'findLast', 'findIndex', 'findLastIndex',
  ]);
  const VIRTUAL_ARRAY_SHORT_CIRCUIT = new Set(['some', 'every', 'find', 'findLast', 'findIndex', 'findLastIndex']);
  const VIRTUAL_ARRAY_TRANSFORMS = new Set(['slice', 'concat', 'reverse', 'toReversed', 'flat']);

  const makeVirtualNumEntry = (n) => ({
    virtualState: null, boolVal: n !== 0, strVal: null, objIds: null, props: null,
  });

  const makeVirtualArrayEntry = (elements) => ({
    virtualState: null, boolVal: true, strVal: null, objIds: null, props: null, elements,
  });

  const applyVirtualArrayTransformReturn = (node, methodName, elements) => {
    let out = elements.map((el) => cloneVirtualEntry(el));
    if (methodName === 'reverse' || methodName === 'toReversed') out.reverse();
    else if (methodName === 'flat') {
      out = out.flatMap((el) => (el?.elements ? el.elements.map((sub) => cloneVirtualEntry(sub)) : [el]));
    } else if (methodName === 'concat') {
      for (const arg of node.arguments || []) {
        const entry = evalVirtualBinding(arg, scopes, 0, allocObjId);
        if (entry?.elements) out.push(...entry.elements.map((sub) => cloneVirtualEntry(sub)));
        else out.push(cloneVirtualEntry(entry));
      }
    } else if (methodName === 'slice' && (node.arguments || []).every((a) => a?.type === 'NumericLiteral')) {
      const start = node.arguments[0]?.value ?? 0;
      const end = node.arguments[1]?.value;
      out = out.slice(start, end);
    }
    callReturnEntries.set(node, makeVirtualArrayEntry(out));
  };

  const storeArrayIterReturn = (node, methodName, collected) => {
    if (methodName === 'map' || methodName === 'flatMap' || methodName === 'filter') {
      callReturnEntries.set(node, makeVirtualArrayEntry(collected.items));
    } else if ((methodName === 'find' || methodName === 'findLast') && collected.found) {
      callReturnEntries.set(node, cloneVirtualEntry(collected.found));
    }
  };

  const collectIterStepResult = (collected, methodName, el, ret) => {
    if (methodName === 'map') collected.items.push(ret || null);
    else if (methodName === 'flatMap') {
      if (ret?.elements) collected.items.push(...ret.elements.map((sub) => cloneVirtualEntry(sub)));
      else if (ret) collected.items.push(ret);
    } else if (methodName === 'filter' && ret?.boolVal !== false) {
      collected.items.push(cloneVirtualEntry(el));
    } else if (methodName === 'find' && ret?.boolVal !== false && !collected.found) {
      collected.found = el;
    } else if (methodName === 'findLast' && ret?.boolVal !== false) {
      collected.found = el;
    }
  };

  const runVirtualArrayIter = (node, methodName, receiver, elements, cb) => {
    if (!elements.length) {
      if (methodName === 'map' || methodName === 'flatMap' || methodName === 'filter') {
        callReturnEntries.set(node, makeVirtualArrayEntry([]));
      }
      return;
    }
    const arrSlot = { entry: receiver || makeVirtualArrayEntry(elements), isMissingOrUndef: false };
    if (elements.length > 16) {
      const joined = elements.reduce((acc, el) => (acc ? joinVirtualEntries(acc, el) : cloneVirtualEntry(el)), null);
      invokeVirtualFnWithArgs(
        cb.fnNode,
        [{ entry: joined, isMissingOrUndef: !joined }, { entry: null, isMissingOrUndef: true }, arrSlot],
        null,
        cb.fnDepth,
        false,
      );
      return;
    }
    const shortCircuit = VIRTUAL_ARRAY_SHORT_CIRCUIT.has(methodName);
    const collected = { items: [], found: null };
    elements.forEach((el, idx) => {
      const beforeStep = shortCircuit && idx > 0 ? cloneVirtualScopes(scopes) : null;
      const ret = invokeVirtualFnWithArgs(
        cb.fnNode,
        [
          { entry: el || null, isMissingOrUndef: !el },
          { entry: makeVirtualNumEntry(idx), isMissingOrUndef: false },
          arrSlot,
        ],
        null,
        cb.fnDepth,
        false,
      );
      if (beforeStep) scopes = joinVirtualScopes(beforeStep, scopes);
      collectIterStepResult(collected, methodName, el, ret);
    });
    storeArrayIterReturn(node, methodName, collected);
  };

  const runVirtualArrayReduce = (node, methodName, receiver, elements, cb) => {
    const ordered = methodName === 'reduceRight' ? [...elements].reverse() : elements;
    const hasSeed = (node.arguments || []).length >= 2;
    let acc = hasSeed ? evalVirtualBinding(node.arguments[1], scopes, 0, allocObjId) : (ordered[0] || null);
    const startIdx = hasSeed ? 0 : 1;
    const arrSlot = { entry: receiver || makeVirtualArrayEntry(elements), isMissingOrUndef: false };
    for (let idx = startIdx; idx < ordered.length && idx < 16; idx += 1) {
      const el = ordered[idx];
      acc = invokeVirtualFnWithArgs(
        cb.fnNode,
        [
          { entry: acc, isMissingOrUndef: !acc },
          { entry: el || null, isMissingOrUndef: !el },
          { entry: makeVirtualNumEntry(idx), isMissingOrUndef: false },
          arrSlot,
        ],
        null,
        cb.fnDepth,
        false,
      );
    }
    if (acc) callReturnEntries.set(node, cloneVirtualEntry(acc));
  };

  const applyVirtualArrayFrom = (node) => {
    const src = node.arguments?.[0];
    const elements = src ? resolveVirtualIterableElements(src, scopes) : null;
    if (!elements) return;
    const mapCb = node.arguments?.[1] ? evalVirtualBinding(node.arguments[1], scopes, 0, allocObjId) : null;
    if (mapCb?.fnNode) runVirtualArrayIter(node, 'map', null, elements, mapCb);
    else callReturnEntries.set(node, makeVirtualArrayEntry(elements.map((el) => cloneVirtualEntry(el))));
  };

  const applyVirtualArrayCall = (node) => {
    if (!isMemberLike(node.callee)) return;
    const methodName = memberPropName(node.callee);
    if (!methodName) return;
    if (node.callee.object?.type === 'Identifier' && node.callee.object.name === 'Array' && methodName === 'from') {
      applyVirtualArrayFrom(node);
      return;
    }
    const receiver = evalVirtualBinding(node.callee.object, scopes, 0, allocObjId);
    const elements = resolveVirtualIterableElements(node.callee.object, scopes);
    if (!elements) return;
    if (VIRTUAL_ARRAY_TRANSFORMS.has(methodName)) {
      applyVirtualArrayTransformReturn(node, methodName, elements);
      return;
    }
    const isIter = VIRTUAL_ARRAY_ITERATORS.has(methodName);
    const isReduce = methodName === 'reduce' || methodName === 'reduceRight';
    if (!isIter && !isReduce) return;
    const cb = node.arguments?.[0] ? evalVirtualBinding(node.arguments[0], scopes, 0, allocObjId) : null;
    if (!cb?.fnNode) return;
    if (isReduce) runVirtualArrayReduce(node, methodName, receiver, elements, cb);
    else runVirtualArrayIter(node, methodName, receiver, elements, cb);
  };

  const resolveVirtualCalledFn = (node) => {
    const callee = node.callee;
    if (FUNC_NODE_TYPES.has(callee?.type)) return { fnNode: callee, fnDepth: scopes.length, args: node.arguments };
    if (callee?.type === 'Identifier') {
      const entry = lookupVirtualEntry(scopes, callee.name);
      if (entry?.fnNode) return { fnNode: entry.fnNode, fnDepth: entry.fnDepth || scopes.length, args: node.arguments };
      if (VIRTUAL_WRAPPER_HOOKS.has(callee.name)) {
        const cb = (node.arguments || []).find((a) => FUNC_NODE_TYPES.has(a?.type));
        return cb ? { fnNode: cb, fnDepth: scopes.length, args: [], forceAwaited: true } : null;
      }
      return null;
    }
    const resolved = evalVirtualBinding(callee, scopes, 0, allocObjId);
    return resolved?.fnNode ? { fnNode: resolved.fnNode, fnDepth: resolved.fnDepth || scopes.length, args: node.arguments } : null;
  };

  const handleVirtualCall = (node) => {
    visitChildren(node);
    if (isFlowStopped()) return;
    applyVirtualObjectAssign(node, scopes, allocObjId);
    const called = resolveVirtualCalledFn(node);
    if (called) invokeVirtualFn(called.fnNode, called.args, node, called.fnDepth, Boolean(called.forceAwaited));
    else applyVirtualArrayCall(node);
    const c = node.callee;
    const isMockCall = isNamedProp(c, 'mock') || isNamedProp(c, 'doMock');
    if (!isMockCall || c.object?.type !== 'Identifier' || c.object.name !== 'jest') return;
    const arg0 = node.arguments?.[0];
    const spec = staticStringValue(arg0) || (arg0 ? evalVirtualBinding(arg0, scopes, 0, allocObjId)?.strVal : null);
    if (!spec) return;
    const args = node.arguments || [];
    const arg1Opt = args[1] && evalVirtualOptionState(args[1], scopes) !== null ? args[1] : null;
    const opts = args.length >= 3 ? args[2] : arg1Opt;
    if (hasTruthyVirtualOption(opts, scopes) && resolver(spec, file)) recordVirtualHit(node, spec);
  };

  const walkVirtualFn = (node) => {
    if (node.computed && node.key) walk(node.key);
    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      scopes[scopes.length - 1].set(node.id.name, {
        virtualState: null, boolVal: true, strVal: null, fnNode: node, fnDepth: scopes.length, objIds: null, props: null,
      });
    }
    if (!node.body) return;
    const isolated = cloneVirtualScopes(scopes);
    const fnScope = new Map();
    shadowVirtualParamNames(node.params, fnScope);
    isolated.push(fnScope);
    fnScopeIdxStack.push(isolated.length - 1);
    const savedRet = virtualReturnCollector;
    const savedCtrl = controlFrames;
    const savedTraps = finallyTraps;
    const savedLabel = pendingLabel;
    virtualReturnCollector = null;
    controlFrames = [];
    finallyTraps = [];
    pendingLabel = null;
    try { walkBranch(node.body, isolated); } finally {
      virtualReturnCollector = savedRet;
      controlFrames = savedCtrl;
      finallyTraps = savedTraps;
      pendingLabel = savedLabel;
      fnScopeIdxStack.pop();
    }
  };

  const walkScopedContainer = (node) => {
    scopes.push(new Map());
    if (Array.isArray(node.body)) hoistVirtualFunctions(node.body, scopes[scopes.length - 1], scopes.length);
    try {
      if (Array.isArray(node.body)) walkStmtList(node.body);
      else visitChildren(node);
    } finally { scopes.pop(); }
  };

  const walkVirtualVarDecl = (node) => {
    const targetIdx = node.kind === 'var' ? fnScopeIdxStack[fnScopeIdxStack.length - 1] : scopes.length - 1;
    const assignTarget = (name, val) => scopes[targetIdx].set(name, val);
    for (const decl of node.declarations || []) {
      if (decl.init) walk(decl.init);
      if (isFlowStopped()) break;
      const initEntry = decl.init ? evalVirtualBinding(decl.init, scopes, 0, allocObjId) : null;
      const isMissing = !decl.init || isUndefinedExpr(decl.init);
      bindVirtualPattern(decl.id, initEntry, isMissing, assignTarget);
    }
  };

  const applyVirtualDirectAssign = (left, right) => {
    if (left?.type === 'Identifier') {
      findVirtualScopeForName(scopes, left.name).set(left.name, evalVirtualBinding(right, scopes, 0, allocObjId));
    } else if (isMemberLike(left)) {
      walkMemberChildren(left, walk);
      updateVirtualMemberBinding(left, right, scopes, allocObjId);
    } else if (left?.type === 'ObjectPattern' || left?.type === 'ArrayPattern') {
      const rhsEntry = right ? evalVirtualBinding(right, scopes, 0, allocObjId) : null;
      const isMissing = !right || isUndefinedExpr(right);
      bindVirtualPattern(left, rhsEntry, isMissing, (name, val) => findVirtualScopeForName(scopes, name).set(name, val));
    }
  };

  const classifyVirtualLogicalAssign = (op, leftEntry, leftBool) => {
    if (op === '||=') {
      if (leftBool === true) return 'skip';
      return leftBool === false ? 'assign' : 'join';
    }
    if (op === '&&=') {
      if (leftBool === false) return 'skip';
      return leftBool === true ? 'assign' : 'join';
    }
    if (!leftEntry) return 'assign';
    if (
      leftEntry.boolVal !== null || leftEntry.virtualState !== null
      || leftEntry.strVal !== null || leftEntry.props?.size || leftEntry.elements?.length
    ) {
      return 'skip';
    }
    return 'join';
  };

  const walkVirtualLogicalAssign = (node) => {
    const leftEntry = evalVirtualBinding(node.left, scopes, 0, allocObjId);
    const leftBool = evalStaticVirtualValue(node.left, scopes);
    const mode = classifyVirtualLogicalAssign(node.operator, leftEntry, leftBool);
    if (mode === 'skip') { if (node.left) walk(node.left); return; }
    const before = cloneVirtualScopes(scopes);
    const rhsRes = walkBranchWithStatus(node.right, cloneVirtualScopes(before));
    if (rhsRes.terminated || rhsRes.suspended || rhsRes.jump) return;
    const saved = scopes;
    scopes = rhsRes.scopes;
    try { applyVirtualDirectAssign(node.left, node.right); } finally { scopes = saved; }
    scopes = mode === 'assign' ? rhsRes.scopes : joinVirtualScopes(before, rhsRes.scopes);
  };

  const walkVirtualAssignment = (node) => {
    if (node.operator === '||=' || node.operator === '&&=' || node.operator === '??=') {
      walkVirtualLogicalAssign(node);
      return;
    }
    if (node.right) walk(node.right);
    if (isFlowStopped()) return;
    if (node.operator !== '=') { if (node.left) walk(node.left); return; }
    applyVirtualDirectAssign(node.left, node.right);
  };

  const walkVirtualIf = (node) => {
    walk(node.test);
    if (isFlowStopped()) return;
    const testBool = evalStaticVirtualValue(node.test, scopes);
    if (testBool === true) { walk(node.consequent); return; }
    if (testBool === false) { if (node.alternate) walk(node.alternate); return; }
    const before = cloneVirtualScopes(scopes);
    const cons = walkBranchWithStatus(node.consequent, cloneVirtualScopes(before));
    const alt = node.alternate
      ? walkBranchWithStatus(node.alternate, cloneVirtualScopes(before))
      : { scopes: before, terminated: false, suspended: false, jump: null };
    const comb = combineVirtualBranches(cons, alt);
    scopes = comb.scopes;
    terminated = comb.terminated;
    suspended = comb.suspended;
    jump = comb.jump;
  };

  const walkVirtualLogical = (node) => {
    walk(node.left);
    if (isFlowStopped()) return;
    const before = cloneVirtualScopes(scopes);
    scopes = joinVirtualScopes(before, walkBranch(node.right, cloneVirtualScopes(before)));
  };

  const bindVirtualLoopLeft = (left, itemEntry = null, isMissing = true) => {
    if (!left) return;
    if (left.type === 'VariableDeclaration') {
      const idx = left.kind === 'var' ? fnScopeIdxStack[fnScopeIdxStack.length - 1] : scopes.length - 1;
      for (const d of left.declarations || []) {
        bindVirtualPattern(d.id, itemEntry, isMissing, (name, val) => scopes[idx].set(name, val));
      }
      return;
    }
    bindVirtualPattern(left, itemEntry, isMissing, (name, val) => findVirtualScopeForName(scopes, name).set(name, val));
  };

  const runLoopPostBody = (node, endScopes) => {
    const saved = scopes;
    const savedTerm = terminated;
    const savedSusp = suspended;
    const savedJump = jump;
    scopes = endScopes;
    terminated = false;
    suspended = false;
    jump = null;
    try {
      if (node.type === 'ForStatement') {
        if (node.update) walk(node.update);
        if (!isFlowStopped() && node.test) walk(node.test);
      } else if ((node.type === 'WhileStatement' || node.type === 'DoWhileStatement') && node.test) {
        walk(node.test);
      }
      if (isFlowStopped()) {
        return { nextIterScopes: null, canContinue: false, exitAfterTest: null, postSusp: suspended, postJump: jump };
      }
      const hasBoolTest = node.test && (node.type === 'ForStatement' || node.type === 'WhileStatement' || node.type === 'DoWhileStatement');
      const testBool = hasBoolTest ? evalStaticVirtualValue(node.test, scopes) : null;
      const canContinue = testBool !== false;
      const exitAfterTest = testBool === true ? null : cloneVirtualScopes(scopes);
      return { nextIterScopes: canContinue ? scopes : null, canContinue, exitAfterTest };
    } finally { scopes = saved; terminated = savedTerm; suspended = savedSusp; jump = savedJump; }
  };

  const walkVirtualLoopStep = (node, startScopes, loopFrame) => {
    loopFrame.continueExits = null;
    const bodyRes = walkBranchWithStatus(node.body, startScopes);
    const fallthrough = (!bodyRes.terminated && !bodyRes.suspended && !bodyRes.jump) ? bodyRes.scopes : null;
    const endOfBody = joinVirtualExitList([fallthrough, loopFrame.continueExits]);
    if (!endOfBody) {
      return {
        nextIterScopes: null,
        canContinue: false,
        exitAfterTest: null,
        allSuspended: bodyRes.suspended,
        allJump: bodyRes.jump,
      };
    }
    return runLoopPostBody(node, endOfBody);
  };

  const runGeneralVirtualLoop = (node, loopFrame, zeroIterExit) => {
    const before = cloneVirtualScopes(scopes);
    const step1 = walkVirtualLoopStep(node, cloneVirtualScopes(before), loopFrame);
    let step2 = null;
    if (step1.canContinue && step1.nextIterScopes) {
      const iter2Start = joinVirtualScopes(before, step1.nextIterScopes);
      step2 = walkVirtualLoopStep(node, cloneVirtualScopes(iter2Start), loopFrame);
    }
    const postExits = joinVirtualExitList([zeroIterExit, loopFrame.breakExits, step1.exitAfterTest, step2?.exitAfterTest]);
    if (postExits) {
      return { scopes: sliceOuterVirtualScopes(postExits, loopFrame.breakBaseLen) };
    }
    if (step2?.allSuspended || step1.allSuspended) return { suspended: true };
    if (step2?.allJump || step1.allJump) return { jump: step2?.allJump || step1.allJump };
    return { terminated: true };
  };

  const runKnownForOfLoop = (node, elements, loopFrame) => {
    if (!elements.length) return { scopes: sliceOuterVirtualScopes(scopes, loopFrame.breakBaseLen) };
    if (elements.length > 16) {
      const joined = elements.reduce((acc, el) => (acc ? joinVirtualEntries(acc, el) : cloneVirtualEntry(el)), null);
      bindVirtualLoopLeft(node.left, joined, !joined);
      return runGeneralVirtualLoop(node, loopFrame, cloneVirtualScopes(scopes));
    }
    let active = cloneVirtualScopes(scopes);
    let lastStep = null;
    for (const el of elements) {
      const saved = scopes;
      scopes = active;
      try { bindVirtualLoopLeft(node.left, el || null, !el); } finally { scopes = saved; }
      lastStep = walkVirtualLoopStep(node, cloneVirtualScopes(active), loopFrame);
      if (!lastStep.nextIterScopes) { active = null; break; }
      active = lastStep.nextIterScopes;
    }
    const exits = joinVirtualExitList([loopFrame.breakExits, active]);
    if (exits) return { scopes: sliceOuterVirtualScopes(exits, loopFrame.breakBaseLen) };
    if (lastStep?.allSuspended) return { suspended: true };
    if (lastStep?.allJump) return { jump: lastStep.allJump };
    return { terminated: true };
  };

  const applyLoopOutcome = (outcome) => {
    if (outcome.scopes) { scopes = outcome.scopes; return; }
    if (outcome.suspended) { suspended = true; return; }
    if (outcome.jump) { jump = outcome.jump; return; }
    if (outcome.terminated) terminated = true;
  };

  const evalLoopHeader = (node) => {
    let entryTestBool = null;
    if (node.type === 'ForStatement') {
      if (node.init) walk(node.init);
      if (!isFlowStopped() && node.test) {
        walk(node.test);
        if (!isFlowStopped()) entryTestBool = evalStaticVirtualValue(node.test, scopes);
      }
    } else if (node.type === 'WhileStatement') {
      if (node.test) {
        walk(node.test);
        if (!isFlowStopped()) entryTestBool = evalStaticVirtualValue(node.test, scopes);
      }
    } else {
      if (node.right) walk(node.right);
    }
    return entryTestBool;
  };

  const walkVirtualLoop = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    const breakBaseLen = scopes.length;
    scopes.push(new Map());
    const loopFrame = { label, breakBaseLen, continueBaseLen: scopes.length, breakExits: null, continueExits: null, isSwitch: false };
    controlFrames.push(loopFrame);
    let outcome = null;
    try {
      const entryTestBool = evalLoopHeader(node);
      if (isFlowStopped()) return;
      if (entryTestBool === false) {
        outcome = { scopes: sliceOuterVirtualScopes(scopes, breakBaseLen) };
        return;
      }
      const elements = node.type === 'ForOfStatement' ? resolveVirtualIterableElements(node.right, scopes) : null;
      if (elements) {
        outcome = runKnownForOfLoop(node, elements, loopFrame);
      } else {
        if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') bindVirtualLoopLeft(node.left);
        const zeroIterExit = entryTestBool === true ? null : cloneVirtualScopes(scopes);
        outcome = runGeneralVirtualLoop(node, loopFrame, zeroIterExit);
      }
    } finally {
      controlFrames.pop();
      scopes.pop();
    }
    if (outcome) applyLoopOutcome(outcome);
  };

  const walkVirtualDoWhile = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    const loopFrame = {
      label, breakBaseLen: scopes.length, continueBaseLen: scopes.length,
      breakExits: null, continueExits: null, isSwitch: false,
    };
    controlFrames.push(loopFrame);
    let outcome = null;
    try {
      const step1 = walkVirtualLoopStep(node, cloneVirtualScopes(scopes), loopFrame);
      let step2 = null;
      if (step1.canContinue && step1.nextIterScopes) {
        const iter2Start = joinVirtualScopes(scopes, step1.nextIterScopes);
        step2 = walkVirtualLoopStep(node, cloneVirtualScopes(iter2Start), loopFrame);
      }
      const postExits = joinVirtualExitList([loopFrame.breakExits, step1.exitAfterTest, step2?.exitAfterTest]);
      if (postExits) outcome = { scopes: postExits };
      else if (step2?.allSuspended || step1.allSuspended) outcome = { suspended: true };
      else if (step2?.allJump || step1.allJump) outcome = { jump: step2?.allJump || step1.allJump };
      else outcome = { terminated: true };
    } finally {
      controlFrames.pop();
    }
    if (outcome) applyLoopOutcome(outcome);
  };

  const walkVirtualCatch = (node) => {
    scopes.push(new Map());
    try {
      if (node.param) bindVirtualPattern(node.param, null, true, (name) => scopes[scopes.length - 1].set(name, null));
      if (node.body) walk(node.body);
    } finally { scopes.pop(); }
  };

  const applyVirtualFinalizerToJumps = (trap, finalizer) => {
    let allNormal = true;
    for (const item of trap.pendingJumps) {
      const finRes = walkBranchWithStatus(finalizer, cloneVirtualScopes(item.fullScopes));
      if (finRes.terminated || finRes.suspended || finRes.jump) {
        allNormal = false;
        continue;
      }
      deliverControlExit(item.targetFrame, item.targetIdx, item.kind, finRes.scopes);
    }
    return allNormal;
  };

  const applyVirtualFinalizerToReturns = (subRet, savedRet, finalizer) => {
    const finRet = {
      entry: null,
      exitScopes: null,
      fullExitScopes: null,
      suspendExits: null,
      baseLen: savedRet.baseLen,
      captureLen: savedRet.captureLen || null,
      fnNode: savedRet.fnNode,
      isUnawaitedAsync: savedRet.isUnawaitedAsync,
    };
    const prevRet = virtualReturnCollector;
    virtualReturnCollector = finRet;
    let finRes;
    try {
      finRes = walkBranchWithStatus(finalizer, cloneVirtualScopes(subRet.fullExitScopes));
    } finally {
      virtualReturnCollector = prevRet;
    }
    savedRet.suspendExits = joinVirtualExitList([savedRet.suspendExits, finRet.suspendExits]);
    if (!finRes.terminated && !finRes.suspended && !finRes.jump) {
      const updatedEntry = refreshVirtualEntryFromScopes(subRet.entry, finRes.scopes);
      recordCollectorExit(savedRet, updatedEntry, finRes.scopes);
    }
    if (finRet.exitScopes || finRet.fullExitScopes) {
      const finExit = finRet.fullExitScopes || finRet.exitScopes;
      if (finRet.entry) {
        savedRet.entry = savedRet.entry ? joinVirtualEntries(savedRet.entry, finRet.entry) : cloneVirtualEntry(finRet.entry);
      }
      if (savedRet.captureLen) savedRet.fullExitScopes = joinVirtualExitList([savedRet.fullExitScopes, finExit]);
      else savedRet.exitScopes = joinVirtualExitList([savedRet.exitScopes, finExit]);
    }
  };

  const runTryCatchPair = (node, before) => {
    const tryRes = walkBranchWithStatus(node.block, cloneVirtualScopes(before));
    if (!node.handler) return tryRes;
    const catchIn = (tryRes.terminated || tryRes.suspended || tryRes.jump)
      ? cloneVirtualScopes(before)
      : joinVirtualScopes(before, tryRes.scopes);
    const catchRes = walkBranchWithStatus(node.handler, cloneVirtualScopes(catchIn));
    return combineVirtualBranches(tryRes, catchRes);
  };

  const runFinallyAfterTry = (subRet, savedRet, trap, comb, finalizer) => {
    if (subRet?.suspendExits && savedRet) {
      savedRet.suspendExits = joinVirtualExitList([savedRet.suspendExits, subRet.suspendExits]);
    }
    if (subRet?.fullExitScopes && savedRet) applyVirtualFinalizerToReturns(subRet, savedRet, finalizer);
    const allJumpsNormal = trap.pendingJumps.length ? applyVirtualFinalizerToJumps(trap, finalizer) : true;
    scopes = comb.scopes;
    terminated = comb.terminated;
    suspended = comb.suspended;
    jump = (comb.jump && allJumpsNormal) ? comb.jump : null;
    if (!isFlowStopped()) walk(finalizer);
    else if (terminated && !suspended && !subRet?.fullExitScopes && !trap.pendingJumps.length) {
      walkBranchWithStatus(finalizer, cloneVirtualScopes(scopes));
    }
  };

  const walkVirtualTry = (node) => {
    const before = cloneVirtualScopes(scopes);
    if (!node.finalizer) {
      const comb = runTryCatchPair(node, before);
      scopes = comb.scopes;
      terminated = comb.terminated;
      suspended = comb.suspended;
      jump = comb.jump;
      return;
    }
    const savedRet = virtualReturnCollector;
    const subRet = savedRet
      ? {
        entry: null, exitScopes: null, fullExitScopes: null, suspendExits: null,
        baseLen: savedRet.baseLen, captureLen: before.length,
        fnNode: savedRet.fnNode, isUnawaitedAsync: savedRet.isUnawaitedAsync,
      }
      : null;
    const trap = { enclosingLen: before.length, frameDepth: controlFrames.length, pendingJumps: [] };
    if (subRet) virtualReturnCollector = subRet;
    finallyTraps.push(trap);
    let comb;
    try { comb = runTryCatchPair(node, before); } finally {
      finallyTraps.pop();
      virtualReturnCollector = savedRet;
    }
    runFinallyAfterTry(subRet, savedRet, trap, comb, node.finalizer);
  };

  const walkVirtualCaseStmts = (stmts, startScopes) => {
    const saved = scopes;
    const savedTerm = terminated;
    const savedSusp = suspended;
    const savedJump = jump;
    scopes = startScopes;
    terminated = false;
    suspended = false;
    jump = null;
    try {
      for (const stmt of stmts || []) {
        walk(stmt);
        if (isFlowStopped()) break;
      }
      return {
        outScopes: scopes,
        stopped: isFlowStopped(),
        caseSuspended: suspended,
        caseTerminated: terminated,
        caseJump: jump,
      };
    } finally { scopes = saved; terminated = savedTerm; suspended = savedSusp; jump = savedJump; }
  };

  const evalSwitchCaseEntries = (cases) => {
    let testScopes = cloneVirtualScopes(scopes);
    const entryByCase = new Map();
    for (const c of cases) {
      if (!c.test) continue;
      testScopes = walkBranch(c.test, cloneVirtualScopes(testScopes));
      entryByCase.set(c, cloneVirtualScopes(testScopes));
    }
    return { testScopes, entryByCase };
  };

  const walkVirtualSwitch = (node) => {
    const label = pendingLabel;
    pendingLabel = null;
    walk(node.discriminant);
    if (isFlowStopped()) return;
    const cases = node.cases || [];
    const hasDefault = cases.some((c) => !c.test);
    const switchBaseLen = scopes.length;
    scopes.push(new Map());
    const switchFrame = {
      label, breakBaseLen: switchBaseLen, continueBaseLen: switchBaseLen,
      breakExits: null, continueExits: null, isSwitch: true,
    };
    controlFrames.push(switchFrame);
    let fallthrough = null;
    let exitsNoDefault = null;
    let anySuspended = false;
    let lastOuterJump = null;
    try {
      for (const c of cases) hoistVirtualFunctions(c.consequent, scopes[scopes.length - 1], scopes.length);
      const { testScopes, entryByCase } = evalSwitchCaseEntries(cases);
      exitsNoDefault = hasDefault ? null : sliceOuterVirtualScopes(testScopes, switchBaseLen);
      for (const c of cases) {
        const entry = c.test ? entryByCase.get(c) : cloneVirtualScopes(testScopes);
        const start = fallthrough ? joinVirtualScopes(entry, fallthrough) : entry;
        const res = walkVirtualCaseStmts(c.consequent, cloneVirtualScopes(start));
        if (!res.stopped) { fallthrough = res.outScopes; continue; }
        fallthrough = null;
        if (res.caseSuspended) anySuspended = true;
        else if (res.caseJump && (res.caseJump.kind !== 'break' || (res.caseJump.label && res.caseJump.label !== label))) {
          lastOuterJump = res.caseJump;
        }
      }
      if (fallthrough) fallthrough = sliceOuterVirtualScopes(fallthrough, switchBaseLen);
    } finally {
      controlFrames.pop();
      scopes.pop();
    }
    const exits = joinVirtualExitList([exitsNoDefault, switchFrame.breakExits, fallthrough]);
    if (exits) { scopes = exits; return; }
    if (lastOuterJump) { jump = lastOuterJump; return; }
    if (anySuspended) { suspended = true; return; }
    terminated = true;
  };

  const walkVirtualReturn = (node) => {
    if (node.argument) {
      if (virtualReturnCollector?.fnNode?.async && !virtualReturnCollector.isUnawaitedAsync) {
        markAwaitedCalls(node.argument, awaitedCalls);
      }
      walk(node.argument);
    }
    if (!isFlowStopped() && virtualReturnCollector) {
      const ret = node.argument ? evalVirtualBinding(node.argument, scopes, 0, allocObjId) : null;
      recordCollectorExit(virtualReturnCollector, ret, scopes);
    }
    terminated = true;
  };

  const walkVirtualAwait = (node) => {
    const insideUnawaited = Boolean(virtualReturnCollector?.isUnawaitedAsync);
    if (node.argument) {
      if (!insideUnawaited) markAwaitedCalls(node.argument, awaitedCalls);
      walk(node.argument);
    }
    if (insideUnawaited && !isFlowStopped()) {
      captureSuspendSnapshot();
      suspended = true;
    }
  };

  const walkVirtualBreak = (node) => {
    const label = node.label?.name || null;
    const match = findControlFrame('break', label);
    if (match) deliverControlExit(match.frame, match.idx, 'break', scopes);
    jump = { kind: 'break', label };
  };

  const walkVirtualContinue = (node) => {
    const label = node.label?.name || null;
    const match = findControlFrame('continue', label);
    if (match) deliverControlExit(match.frame, match.idx, 'continue', scopes);
    jump = { kind: 'continue', label };
  };

  const VIRTUAL_LOOP_OR_SWITCH = new Set([
    'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'SwitchStatement',
  ]);

  const walkVirtualLabeled = (node) => {
    const label = node.label?.name || null;
    if (VIRTUAL_LOOP_OR_SWITCH.has(node.body?.type)) {
      const prevLabel = pendingLabel;
      pendingLabel = label;
      try { walk(node.body); } finally { pendingLabel = prevLabel; }
      return;
    }
    const frame = {
      label, breakBaseLen: scopes.length, continueBaseLen: scopes.length,
      breakExits: null, continueExits: null, isSwitch: true,
    };
    controlFrames.push(frame);
    try { walk(node.body); } finally { controlFrames.pop(); }
    if (jump?.kind === 'break' && jump.label === label) jump = null;
    if (frame.breakExits) {
      scopes = isFlowStopped() ? frame.breakExits : joinVirtualScopes(scopes, frame.breakExits);
      terminated = false;
      suspended = false;
    }
  };

  const walkVirtualThrow = (node) => {
    if (node.argument) walk(node.argument);
    terminated = true;
  };

  const walkVirtualUnary = (node) => {
    if (node.operator === 'delete' && isMemberLike(node.argument)) {
      walkMemberChildren(node.argument, walk);
      if (!isFlowStopped()) deleteVirtualMemberBinding(node.argument, scopes, allocObjId);
      return;
    }
    visitChildren(node);
  };

  const virtualHandlers = {
    Program: (node) => walkStmtList(node.body),
    VariableDeclaration: walkVirtualVarDecl,
    AssignmentExpression: walkVirtualAssignment,
    ReturnStatement: walkVirtualReturn,
    AwaitExpression: walkVirtualAwait,
    BreakStatement: walkVirtualBreak,
    ContinueStatement: walkVirtualContinue,
    LabeledStatement: walkVirtualLabeled,
    ThrowStatement: walkVirtualThrow,
    UnaryExpression: walkVirtualUnary,
    IfStatement: walkVirtualIf,
    ConditionalExpression: walkVirtualIf,
    LogicalExpression: walkVirtualLogical,
    ForStatement: walkVirtualLoop,
    ForInStatement: walkVirtualLoop,
    ForOfStatement: walkVirtualLoop,
    WhileStatement: walkVirtualLoop,
    DoWhileStatement: walkVirtualDoWhile,
    SwitchStatement: walkVirtualSwitch,
    TryStatement: walkVirtualTry,
    CatchClause: walkVirtualCatch,
    CallExpression: handleVirtualCall,
    OptionalCallExpression: handleVirtualCall,
  };

  const walk = (node) => {
    if (!node || typeof node !== 'object' || !node.type) return;
    if (FUNC_NODE_TYPES.has(node.type)) { walkVirtualFn(node); return; }
    if (virtualHandlers[node.type]) { virtualHandlers[node.type](node); return; }
    if (SCOPE_BLOCK_TYPES.has(node.type)) { walkScopedContainer(node); return; }
    visitChildren(node);
  };

  hoistVirtualFunctions(ast.program.body, scopes[0]);
  walk(ast.program);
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
    id: 'no-blind-anthropic-content-zero',
    scope: 'server',
    message:
      'In files calling Anthropic SDK responses directly, never read content[0].text without inline stripThinkingBlocks(...) — use anthropicText() (server/services/llm/call.js) or stripThinkingBlocks(resp).content?.[0]?.text.',
    allowlist: new Set(['server/services/llm/deep.js', 'server/services/llm/call.js']),
    check(file, src, ast) {
      return checkBlindAnthropicContentZero(file, src, ast);
    },
  },
  {
    id: 'node-cron-requires-et-timezone',
    scope: 'server',
    message:
      'cron.schedule() must pass an inline { timezone: "America/New_York" } literal — Railway runs TZ=UTC and the portal is Eastern-only.',
    allowlist: new Set(['server/utils/scheduled-cron.js']),
    check(file, src, ast) {
      return checkCronTimezone(file, src, ast);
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
      || (mayImportComponentsUi(relPath, src) && /\bD\b/.test(src))
      || RETIRED_COMPANY_NAME_RX.test(src);
  }
  return RETIRED_COMPANY_NAME_RX.test(src)
    || (CONTENT_PRECHECK_RX.test(src) && RAW_ANTHROPIC_PRECHECK_RX.test(src))
    || CRON_PRECHECK_RX.test(src);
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
    else if (/\.test\.jsx?$/.test(e.name)) out.push(full);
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

function main() {
  const files = SCAN_DIRS.reduce((acc, d) => walk(d, acc), []).concat(
    SCAN_FILES.filter((f) => fs.existsSync(f)),
  );

  let violations = 0;
  for (const file of files) {
    const relPath = rel(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const hit of checkSource(relPath, src)) {
      violations += 1;
      console.error(`${relPath}:${hit.line}  [${hit.rule}]`);
      console.error(`    ${hit.excerpt}`);
      console.error(`    ${hit.message}\n`);
    }
  }

  // Rule 14 — no { virtual: true } jest mocks for real modules in test files.
  const testFiles = TEST_SCAN_DIRS.reduce((acc, d) => walkTests(d, acc), []);
  for (const file of testFiles) {
    const relPath = rel(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const hit of checkVirtualMocksInSource(file, src)) {
      violations += 1;
      console.error(`${relPath}:${hit.line}  [no-virtual-mock-real-module]`);
      console.error(`    ${hit.excerpt}`);
      console.error(`    Remove { virtual: true } from jest.mock('${hit.spec}') — '${hit.spec}' resolves to a real module on disk, and warmed shared Jest workers bypass virtual mocks for real packages.\n`);
    }
  }

  // Markers Railway injects into a deployment's build, never a credential a
  // developer exports (RAILWAY_TOKEN must not switch the rule off locally).
  const onRailway = Boolean(process.env.RAILWAY_DEPLOYMENT_ID || process.env.RAILWAY_GIT_COMMIT_SHA);
  violations += checkMarkdownBudgets();
  violations += checkGateIndex(onRailway);
  violations += checkGateCatalogue(onRailway);

  if (violations) {
    console.error(`check:domain-rules — ${violations} violation(s) in ${files.length} runtime + ${testFiles.length} test files.`);
    process.exit(1);
  }
  console.log(`check:domain-rules — clean (${files.length} runtime + ${testFiles.length} test files scanned).`);
}

if (require.main === module) main();

module.exports = {
  RULES,
  checkSource,
  checkVirtualMocksInSource,
  moduleExistsOnDisk,
};
