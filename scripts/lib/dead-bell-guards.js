'use strict';
// Fail-closed AST dead-bell wire guardrails (Rule 19: no-dead-bell-wire, owner 2026-12-15 Phase 1).
const fs = require('fs');
const path = require('path');
const { parseTestAst: parseCodeAst } = require('./test-guards');

const ROOT = path.resolve(__dirname, '../..');
const BELL_POLICY_REL = 'server/services/notification-bell-policy.js';
const TRIGGERS_REL = 'server/services/notification-triggers.js';
const DEAD_BELL_BASELINE_REL = 'server/tests/fixtures/dead-bell-wire-baseline.json';
const DEAD_BELL_BASELINE_PATH = path.join(ROOT, DEAD_BELL_BASELINE_REL);
const PLUMBING_ALLOWLIST = new Set([
  'server/services/notification-service.js', 'server/services/notification-triggers.js',
  'server/services/admin-alert-compose.js', 'server/services/admin-alert-episodes.js', 'server/services/admin-alert-injected.js',
]);
const BELL_PRECHECK_RX = /\b(?:triggerNotification|notifyAdmin|writeAdmin|raiseAdminAlert|notification-service|notification-triggers|admin-alert-compose|NotificationService|notificationService)\b/;
const SERVICE_MOD_RX = /(?:^|\/)notification-service(?:\.[cm]?js)?$/;
const TRIGGERS_MOD_RX = /(?:^|\/)notification-triggers(?:\.[cm]?js)?$/;
const COMPOSE_MOD_RX = /(?:^|\/)admin-alert-compose(?:\.[cm]?js)?$/;
const DIRECT_FN_KINDS = new Map([['triggerNotification', 'trigger'], ['notifyAdmin', 'notifyAdmin'], ['writeAdmin', 'notifyAdmin'], ['raiseAdminAlert', 'raiseAdminAlert']]);
const INVOKE_HELPERS = new Set(['call', 'apply', 'bind']);
const SCOPE_TYPES = new Set(['Program', 'BlockStatement', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ClassMethod', 'ObjectMethod', 'ClassPrivateMethod', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement']);
const SKIP_KEYS = new Set(['loc', 'start', 'end', 'tokens', 'comments', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);

const isMember = (n) => Boolean(n && (n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression'));
const isCall = (n) => Boolean(n && (n.type === 'CallExpression' || n.type === 'OptionalCallExpression'));
const excerptAt = (lines, line) => (lines[(line || 1) - 1] || '').trim().slice(0, 120);
const staticStr = (n) => (n?.type === 'StringLiteral' ? n.value : (n?.type === 'TemplateLiteral' && n.expressions.length === 0 ? n.quasis.map((q) => q.value.cooked ?? q.value.raw).join('') : null));
const keyName = (p) => (!p ? null : (!p.computed && p.key?.type === 'Identifier' ? p.key.name : staticStr(p.key)));
const memberProp = (n) => (!isMember(n) ? null : (!n.computed && n.property?.type === 'Identifier' ? n.property.name : (n.computed ? staticStr(n.property) : null)));

function extractStringArray(arrNode, label) {
  if (arrNode?.type !== 'ArrayExpression') throw new Error(`Expected ArrayExpression for ${label}`);
  return (arrNode.elements || []).map((el) => {
    const val = staticStr(el);
    if (val === null) throw new Error(`Non-literal element in ${label}`);
    return val;
  });
}
function extractStringSet(initNode, label) {
  if (initNode?.type !== 'NewExpression' || initNode.callee?.name !== 'Set') throw new Error(`Expected new Set([...]) for ${label}`);
  return new Set(extractStringArray(initNode.arguments?.[0], label));
}
function findTopLevelInit(ast, varName) {
  for (const stmt of ast.program.body) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const d of stmt.declarations || []) if (d.id?.type === 'Identifier' && d.id.name === varName) return d.init;
  }
  return null;
}
function markPropOverwritten(state) {
  if (!state.found) return;
  state.found = false;
  state.value = null;
  state.overwritten = true;
}
function scanObjProps(objNode, propName, state) {
  for (const p of objNode.properties || []) {
    if (p.type === 'SpreadElement') {
      if (p.argument?.type === 'ObjectExpression') scanObjProps(p.argument, propName, state);
      else { state.hasSpread = true; markPropOverwritten(state); }
      continue;
    }
    if (p.type !== 'ObjectProperty') continue;
    const k = keyName(p);
    if (k === null) { state.hasComputed = true; markPropOverwritten(state); }
    else if (k === propName) { state.found = true; state.value = p.value; state.overwritten = false; }
  }
}
function getObjPropValue(objNode, propName) {
  const state = { found: false, value: null, hasSpread: false, hasComputed: false, overwritten: false };
  if (objNode?.type === 'ObjectExpression') scanObjProps(objNode, propName, state);
  return state;
}
function extractTriggerRegistry(triggersAst) {
  const init = findTopLevelInit(triggersAst, 'TRIGGER_REGISTRY');
  if (init?.type !== 'ObjectExpression') throw new Error('Could not find top-level TRIGGER_REGISTRY object');
  const map = new Map();
  for (const prop of init.properties || []) {
    if (prop.type !== 'ObjectProperty') throw new Error('Non-property entry in TRIGGER_REGISTRY');
    const key = keyName(prop);
    if (!key) throw new Error('Dynamic key in TRIGGER_REGISTRY');
    const catProp = getObjPropValue(prop.value, 'category');
    const category = catProp.found ? staticStr(catProp.value) : null;
    if (catProp.found && category === null) throw new Error(`Dynamic category on trigger ${key}`);
    map.set(key, category);
  }
  return map;
}
function loadBellCatalogFromSources(policySrc, triggersSrc) {
  const policyAst = parseCodeAst(policySrc, BELL_POLICY_REL);
  const triggersAst = parseCodeAst(triggersSrc, TRIGGERS_REL);
  if (!policyAst) throw new Error(`Failed to parse ${BELL_POLICY_REL}`);
  if (!triggersAst) throw new Error(`Failed to parse ${TRIGGERS_REL}`);
  const triggerAllowlist = extractStringSet(findTopLevelInit(policyAst, 'TRIGGER_BELL_ALLOWLIST'), 'TRIGGER_BELL_ALLOWLIST');
  const gatedTriggerAllowlist = extractStringSet(findTopLevelInit(policyAst, 'GATED_TRIGGER_BELL_ALLOWLIST'), 'GATED_TRIGGER_BELL_ALLOWLIST');
  const triggerDenylist = extractStringSet(findTopLevelInit(policyAst, 'TRIGGER_BELL_DENYLIST'), 'TRIGGER_BELL_DENYLIST');
  const categoryAllowlist = extractStringSet(findTopLevelInit(policyAst, 'CATEGORY_BELL_ALLOWLIST'), 'CATEGORY_BELL_ALLOWLIST');
  const defaultOnCategories = extractStringSet(findTopLevelInit(policyAst, 'DEFAULT_ON_CATEGORIES'), 'DEFAULT_ON_CATEGORIES');
  const overridableCategories = new Set(extractStringArray(findTopLevelInit(policyAst, 'OVERRIDABLE_CATEGORIES'), 'OVERRIDABLE_CATEGORIES'));
  const triggerRegistry = extractTriggerRegistry(triggersAst);
  if (!triggerAllowlist.size || !categoryAllowlist.size || !overridableCategories.size || !triggerRegistry.size) throw new Error('Extracted bell catalog is unexpectedly empty');
  return {
    triggerAllowlist, gatedTriggerAllowlist, triggerDenylist, categoryAllowlist, defaultOnCategories, overridableCategories, triggerRegistry,
    knownCategories: new Set([...categoryAllowlist, ...defaultOnCategories, ...overridableCategories]),
    defaultRingingCategories: new Set([...categoryAllowlist, ...defaultOnCategories]),
    ringingTriggerKeys: new Set([...triggerAllowlist, ...gatedTriggerAllowlist]),
  };
}
const loadBellCatalog = (root = ROOT) => loadBellCatalogFromSources(
  fs.readFileSync(path.join(root, BELL_POLICY_REL), 'utf8'),
  fs.readFileSync(path.join(root, TRIGGERS_REL), 'utf8'),
);

function checkBellRegistryConsistency(catalog, baseline = {}) {
  const problems = [];
  for (const key of [...catalog.triggerAllowlist, ...catalog.gatedTriggerAllowlist]) {
    if (!catalog.triggerRegistry.has(key)) problems.push({ file: BELL_POLICY_REL, kind: 'orphan-allowlist-trigger', detail: `Trigger '${key}' is in bell policy allowlist but missing from TRIGGER_REGISTRY.` });
  }
  for (const cat of catalog.defaultOnCategories) {
    if (!catalog.overridableCategories.has(cat)) problems.push({ file: BELL_POLICY_REL, kind: 'unoverridable-default-on-category', detail: `Category '${cat}' is in DEFAULT_ON_CATEGORIES but missing from OVERRIDABLE_CATEGORIES.` });
  }
  const legacyRegCats = new Set(baseline.registryUnknownCategories || []);
  const seenLegacy = new Set();
  for (const [key, cat] of catalog.triggerRegistry.entries()) {
    if (!cat || catalog.knownCategories.has(cat)) continue;
    if (legacyRegCats.has(key)) seenLegacy.add(key);
    else problems.push({ file: TRIGGERS_REL, kind: 'registry-unknown-category', detail: `TRIGGER_REGISTRY.${key} uses category '${cat}', which is not in notification-bell-policy.js.` });
  }
  for (const key of legacyRegCats) {
    if (!seenLegacy.has(key)) problems.push({ file: DEAD_BELL_BASELINE_REL, kind: 'stale-registry-baseline', detail: `registryUnknownCategories entry '${key}' is resolved — remove it from ${DEAD_BELL_BASELINE_REL}.` });
  }
  return problems;
}

const lookupScope = (name, scopes) => { for (let i = scopes.length - 1; i >= 0; i -= 1) if (scopes[i].has(name)) return scopes[i].get(name); return null; };
function resolveStrings(node, scopes, depth = 0) {
  if (!node || depth > 4) return null;
  const lit = staticStr(node);
  if (lit !== null) return [lit];
  if (node.type === 'Identifier') {
    const entry = lookupScope(node.name, scopes);
    return entry?.kind === 'constStr' ? entry.values : null;
  }
  if (node.type === 'ConditionalExpression') {
    const c = resolveStrings(node.consequent, scopes, depth + 1);
    const a = resolveStrings(node.alternate, scopes, depth + 1);
    return c && a ? [...new Set([...c, ...a])] : null;
  }
  return null;
}
function moduleKindFromSpec(spec) {
  if (!spec) return null;
  if (SERVICE_MOD_RX.test(spec)) return 'serviceMod';
  if (TRIGGERS_MOD_RX.test(spec)) return 'triggersMod';
  return COMPOSE_MOD_RX.test(spec) ? 'composeMod' : null;
}
const requireModuleKind = (n) => (isCall(n) && n.callee?.type === 'Identifier' && n.callee.name === 'require' ? moduleKindFromSpec(staticStr(n.arguments?.[0])) : null);
function bindPatternOther(pat, map) {
  if (!pat) return;
  if (pat.type === 'Identifier') map.set(pat.name, { kind: 'other' });
  else if (pat.type === 'AssignmentPattern') bindPatternOther(pat.left, map);
  else if (pat.type === 'RestElement') bindPatternOther(pat.argument, map);
  else if (pat.type === 'ArrayPattern') (pat.elements || []).forEach((e) => bindPatternOther(e, map));
  else if (pat.type === 'ObjectPattern') (pat.properties || []).forEach((p) => bindPatternOther(p.type === 'RestElement' ? p.argument : p.value, map));
}
function fnKindForExport(modKind, prop) {
  if (modKind === 'triggersMod' && prop === 'triggerNotification') return 'trigger';
  if (modKind === 'composeMod' && prop === 'raiseAdminAlert') return 'raiseAdminAlert';
  if (modKind === 'serviceMod' && (prop === 'notifyAdmin' || prop === 'writeAdmin')) return 'notifyAdmin';
  return modKind === 'serviceMod' && prop === 'create' ? 'serviceCreate' : null;
}
function bindObjectDestructure(pat, modKind, map) {
  for (const p of pat.properties || []) {
    if (p.type === 'RestElement') { bindPatternOther(p.argument, map); continue; }
    const fnKind = fnKindForExport(modKind, keyName(p));
    if (fnKind && p.value?.type === 'Identifier') map.set(p.value.name, { kind: 'fn', fnKind });
    else bindPatternOther(p.value, map);
  }
}
function resolvedModKind(expr, scopes) {
  const direct = requireModuleKind(expr);
  if (direct) return direct;
  if (expr?.type !== 'Identifier') return null;
  const entry = lookupScope(expr.name, scopes);
  if (entry?.kind === 'mod') return entry.modKind;
  return !entry && (expr.name === 'NotificationService' || expr.name === 'notificationService') ? 'serviceMod' : null;
}
function resolveObjExpr(node, scopes) {
  if (!node) return null;
  if (node.type === 'ObjectExpression') return node;
  if (node.type === 'Identifier') {
    const entry = lookupScope(node.name, scopes);
    return entry?.kind === 'constObj' ? entry.node : null;
  }
  return null;
}
function extractBindTarget(expr, scopes) {
  if (!isCall(expr) || !isMember(expr.callee) || memberProp(expr.callee) !== 'bind') return null;
  const base = classifyTargetInfo(expr.callee.object, scopes);
  if (!base) return null;
  const raw = (expr.arguments || []).slice(1);
  const hasSpread = raw.some((a) => a?.type === 'SpreadElement');
  const combined = (base.boundArgs === null || hasSpread) ? null : [...base.boundArgs, ...raw];
  return { fnKind: base.fnKind, boundArgs: combined };
}
function bindDeclarator(d, declKind, map, stack) {
  const modKind = resolvedModKind(d.init, stack);
  if (modKind) {
    if (d.id?.type === 'Identifier') map.set(d.id.name, { kind: 'mod', modKind });
    else if (d.id?.type === 'ObjectPattern') bindObjectDestructure(d.id, modKind, map);
    else bindPatternOther(d.id, map);
    return;
  }
  if (d.id?.type === 'Identifier') {
    const bound = extractBindTarget(d.init, stack);
    if (bound) { map.set(d.id.name, { kind: 'fn', fnKind: bound.fnKind, boundArgs: bound.boundArgs }); return; }
    const aliased = classifyTargetInfo(d.init, stack);
    if (aliased) { map.set(d.id.name, { kind: 'fn', fnKind: aliased.fnKind, boundArgs: aliased.boundArgs }); return; }
    if (declKind === 'const' && d.init?.type === 'ObjectExpression') { map.set(d.id.name, { kind: 'constObj', node: d.init }); return; }
    const strVals = declKind === 'const' ? resolveStrings(d.init, stack) : null;
    if (strVals) { map.set(d.id.name, { kind: 'constStr', values: strVals }); return; }
  }
  bindPatternOther(d.id, map);
}
function bindImport(stmt, map) {
  const modKind = moduleKindFromSpec(staticStr(stmt.source));
  for (const s of stmt.specifiers || []) {
    if (!modKind) { map.set(s.local.name, { kind: 'other' }); continue; }
    if (s.type === 'ImportSpecifier') {
      const fnKind = fnKindForExport(modKind, s.imported?.name || staticStr(s.imported));
      map.set(s.local.name, fnKind ? { kind: 'fn', fnKind } : { kind: 'other' });
    } else map.set(s.local.name, { kind: 'mod', modKind });
  }
}
function bindStatement(s, map, stack) {
  if (s.type === 'ExportNamedDeclaration' && s.declaration) { bindStatement(s.declaration, map, stack); return; }
  if (s.type === 'ImportDeclaration') bindImport(s, map);
  else if (s.type === 'VariableDeclaration') (s.declarations || []).forEach((d) => bindDeclarator(d, s.kind, map, stack));
  else if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id?.type === 'Identifier') map.set(s.id.name, { kind: 'other' });
}
function buildScopeMap(node, parentScopes) {
  const map = new Map();
  if (node.id?.type === 'Identifier') map.set(node.id.name, { kind: 'other' });
  (node.params || []).forEach((p) => bindPatternOther(p, map));
  if (node.type === 'CatchClause') bindPatternOther(node.param, map);
  const stack = [...parentScopes, map];
  (Array.isArray(node.body) ? node.body : []).forEach((s) => bindStatement(s, map, stack));
  if (node.init?.type === 'VariableDeclaration') bindStatement(node.init, map, stack);
  if (node.left?.type === 'VariableDeclaration') bindStatement(node.left, map, stack);
  return map;
}
function isServiceObject(obj, scopes) {
  if (!obj) return false;
  if (requireModuleKind(obj) === 'serviceMod') return true;
  if (obj.type !== 'Identifier') return false;
  const entry = lookupScope(obj.name, scopes);
  return entry?.kind === 'mod' ? entry.modKind === 'serviceMod' : (obj.name === 'NotificationService' || obj.name === 'notificationService');
}
function classifyIdentTarget(name, scopes) {
  const entry = lookupScope(name, scopes);
  if (entry?.kind === 'fn') return { fnKind: entry.fnKind, boundArgs: entry.boundArgs === undefined ? [] : entry.boundArgs };
  if (entry) return null;
  const direct = DIRECT_FN_KINDS.get(name);
  return direct ? { fnKind: direct, boundArgs: [] } : null;
}
function classifyTargetInfo(expr, scopes) {
  if (!expr) return null;
  if (expr.type === 'Identifier') return classifyIdentTarget(expr.name, scopes);
  if (isCall(expr)) return extractBindTarget(expr, scopes);
  const prop = memberProp(expr);
  if (!prop) return null;
  if (DIRECT_FN_KINDS.has(prop)) return { fnKind: DIRECT_FN_KINDS.get(prop), boundArgs: [] };
  return prop === 'create' && isServiceObject(expr.object, scopes) ? { fnKind: 'serviceCreate', boundArgs: [] } : null;
}
function mergeBoundArgs(boundArgs, callArgs) {
  if (boundArgs === null || callArgs === null) return null;
  return [...boundArgs, ...callArgs];
}
function unwrapReflectApply(callee, rawArgs, scopes) {
  if (!isMember(callee) || callee.object?.type !== 'Identifier' || callee.object.name !== 'Reflect' || memberProp(callee) !== 'apply') return null;
  const wrapped = classifyTargetInfo(rawArgs[0], scopes);
  if (!wrapped) return null;
  const callArgs = rawArgs[2]?.type === 'ArrayExpression' ? rawArgs[2].elements : null;
  return { fnKind: wrapped.fnKind, args: mergeBoundArgs(wrapped.boundArgs, callArgs) };
}
function unwrapInvokeHelper(callee, rawArgs, scopes) {
  const helper = memberProp(callee);
  if (!INVOKE_HELPERS.has(helper)) return null;
  const wrapped = classifyTargetInfo(callee.object, scopes);
  if (!wrapped) return null;
  const callArgs = helper === 'apply' ? (rawArgs[1]?.type === 'ArrayExpression' ? rawArgs[1].elements : null) : rawArgs.slice(1);
  return { fnKind: wrapped.fnKind, args: mergeBoundArgs(wrapped.boundArgs, callArgs) };
}
function unwrapCallTarget(callNode, scopes, parent) {
  if (isMember(callNode.callee) && memberProp(callNode.callee) === 'bind') {
    const trackedBind = parent?.type === 'VariableDeclarator' && parent.init === callNode && parent.id?.type === 'Identifier';
    const immediateCall = isCall(parent) && parent.callee === callNode;
    if (trackedBind || immediateCall) return null;
  }
  const rawArgs = callNode.arguments || [];
  const direct = classifyTargetInfo(callNode.callee, scopes);
  if (direct) return { fnKind: direct.fnKind, args: mergeBoundArgs(direct.boundArgs, rawArgs) };
  return unwrapReflectApply(callNode.callee, rawArgs, scopes) || unwrapInvokeHelper(callNode.callee, rawArgs, scopes);
}
const firstArgStrings = (args, scopes) => (args?.length && args[0] && args[0].type !== 'SpreadElement' ? resolveStrings(args[0], scopes) : null);
const readBoolProp = (obj, prop) => { const p = getObjPropValue(obj, prop); return p.found && p.value?.type === 'BooleanLiteral' ? p.value.value : null; };

function checkTriggerCall(args, scopes, catalog, emit) {
  const keys = firstArgStrings(args, scopes);
  if (!keys) { emit('dynamic-trigger-key', 'triggerNotification key must be a static string literal registered in TRIGGER_REGISTRY.'); return; }
  for (const key of keys) if (!catalog.triggerRegistry.has(key)) emit('unknown-trigger-key', `Unknown triggerNotification key '${key}' (missing from TRIGGER_REGISTRY).`);
}
function validateTriggerKeyProp(obj, propName, label, scopes, catalog, emit) {
  const p = getObjPropValue(obj, propName);
  if (p.overwritten) { emit('dynamic-meta-trigger-key', `${label} may be overwritten by a later spread or computed property.`); return []; }
  if (!p.found || p.value?.type === 'NullLiteral') return [];
  const vals = resolveStrings(p.value, scopes);
  if (!vals) { emit('dynamic-meta-trigger-key', `${label} must resolve to a static TRIGGER_REGISTRY key.`); return []; }
  for (const v of vals) if (!catalog.triggerRegistry.has(v)) emit('unknown-meta-trigger-key', `${label} '${v}' is missing from TRIGGER_REGISTRY.`);
  return vals;
}
function checkMetaTriggerProps(optsArg, scopes, catalog, emit) {
  const optsNode = resolveObjExpr(optsArg, scopes);
  if (!optsNode) return { triggerKeys: [], bell: null, bellDefault: false, activityFeed: false };
  const metaProp = getObjPropValue(optsNode, 'metadata');
  const metaObj = metaProp.found ? resolveObjExpr(metaProp.value, scopes) : null;
  const feedProp = getObjPropValue(metaObj, 'feed');
  const feedVals = feedProp.found ? resolveStrings(feedProp.value, scopes) : null;
  // Validate bannerKind separately: notifyAdmin strips bannerKind before bellAllowed, so it never enables ringing.
  validateTriggerKeyProp(optsNode, 'bannerKind', 'bannerKind', scopes, catalog, emit);
  return {
    bell: readBoolProp(optsNode, 'bell'),
    bellDefault: readBoolProp(optsNode, 'bellDefault') === true,
    activityFeed: Boolean(feedVals && feedVals.every((v) => v === 'activity')),
    triggerKeys: validateTriggerKeyProp(metaObj, 'triggerKey', 'metadata.triggerKey', scopes, catalog, emit),
  };
}
function isNeedsYouOwnerAlert(specArg, metaInfo, scopes) {
  if (metaInfo.bell === false || metaInfo.activityFeed) return false;
  const specNode = resolveObjExpr(specArg, scopes);
  if (!specNode) return Boolean(specArg);
  const sevProp = getObjPropValue(specNode, 'severity');
  const sevs = sevProp.found ? resolveStrings(sevProp.value, scopes) : null;
  if (!sevs && (sevProp.hasSpread || sevProp.hasComputed || sevProp.overwritten)) return true;
  if (!sevs || !sevs.includes('needs-you')) return false;
  const whos = resolveStrings(getObjPropValue(specNode, 'who').value, scopes);
  return !(whos && whos.every((w) => w === 'claude'));
}
function canRingByDefault(cats, specArg, metaInfo, scopes, catalog) {
  if (metaInfo.bell === true) return true;
  const specNode = resolveObjExpr(specArg, scopes);
  if (readBoolProp(specNode, 'contact') === true || readBoolProp(specNode, 'promise') === true) return true;
  if (metaInfo.triggerKeys.some((k) => catalog.gatedTriggerAllowlist.has(k) || catalog.triggerAllowlist.has(k))) return true;
  // Mirror notification-bell-policy.js precedence: trigger denylist beats bellDefault and category allowlists.
  if (metaInfo.triggerKeys.some((k) => catalog.triggerDenylist.has(k))) return false;
  if (metaInfo.bellDefault) return true;
  return Boolean(cats && cats.every((c) => catalog.defaultRingingCategories.has(c)));
}
function checkAdminCall(fnKind, args, scopes, catalog, emit) {
  const cats = firstArgStrings(args, scopes);
  if (!cats) emit('dynamic-bell-category', `${fnKind} category must be a static string literal listed in notification-bell-policy.js.`);
  else for (const cat of cats) if (!catalog.knownCategories.has(cat)) emit('unknown-bell-category', `${fnKind} category '${cat}' is not listed in notification-bell-policy.js (dead letterbox).`);
  const metaInfo = checkMetaTriggerProps(args?.[fnKind === 'raiseAdminAlert' ? 2 : 3], scopes, catalog, emit);
  if (fnKind === 'raiseAdminAlert' && isNeedsYouOwnerAlert(args?.[1], metaInfo, scopes) && !canRingByDefault(cats, args?.[1], metaInfo, scopes, catalog)) {
    emit('silenced-needs-you-bell', `raiseAdminAlert(${cats ? cats.join('|') : 'dynamic'}, needs-you) is silenced by default under GATE_ADMIN_BELL_POLICY; pass bell: true, bellDefault: true, contact/promise, or a default-on category.`);
  }
}
function isDefinitelyNonAdminRecipient(recProp, scopes) {
  if (!recProp.found) return !(recProp.hasSpread || recProp.hasComputed || recProp.overwritten);
  if (recProp.hasSpread || recProp.hasComputed) return false;
  const recs = resolveStrings(recProp.value, scopes);
  return Boolean(recs && recs.every((r) => r !== 'admin'));
}
function checkServiceCreateCall(args, scopes, catalog, emit) {
  const obj = resolveObjExpr(args?.[0], scopes);
  if (!obj) { emit('dynamic-bell-category', 'NotificationService.create payload must be a static object literal with a static category.'); return; }
  if (isDefinitelyNonAdminRecipient(getObjPropValue(obj, 'recipientType'), scopes)) return;
  const catProp = getObjPropValue(obj, 'category');
  const cats = catProp.found ? resolveStrings(catProp.value, scopes) : null;
  if (!cats) { emit('dynamic-bell-category', 'NotificationService.create(admin) category must be a static string literal in notification-bell-policy.js.'); return; }
  for (const cat of cats) if (!catalog.knownCategories.has(cat)) emit('unknown-bell-category', `NotificationService.create(admin) category '${cat}' is not in notification-bell-policy.js.`);
}
function walkScoped(node, visit, scopes, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((c) => walkScoped(c, visit, scopes, parent)); return; }
  const pushed = Boolean(node.type && SCOPE_TYPES.has(node.type));
  if (pushed) scopes.push(buildScopeMap(node, scopes));
  if (!node.type || visit(node, scopes, parent) !== false) {
    for (const k of Object.keys(node)) if (!SKIP_KEYS.has(k) && node[k] && typeof node[k] === 'object') walkScoped(node[k], visit, scopes, node.type ? node : parent);
  }
  if (pushed) scopes.pop();
}
function checkDeadBellWiresInSource(relPath, src, catalog, preAst = undefined) {
  if (PLUMBING_ALLOWLIST.has(relPath) || !relPath.startsWith('server/') || !BELL_PRECHECK_RX.test(src)) return [];
  const lines = src.split('\n');
  const ast = typeof preAst === 'function' ? preAst() : (preAst === undefined ? parseCodeAst(src, relPath) : preAst);
  if (!ast) return [{ kind: 'parse-error', line: 1, excerpt: excerptAt(lines, 1), message: 'Failed to parse file; fix syntax so dead-bell checks can verify it.', parseError: true }];
  const hits = [];
  walkScoped(ast, (n, scopes, parent) => {
    if (!isCall(n)) return;
    const target = unwrapCallTarget(n, scopes, parent);
    if (!target) return;
    const line = n.loc?.start?.line || 1;
    const emit = (kind, message) => hits.push({ kind, line, excerpt: excerptAt(lines, line), message });
    if (target.fnKind === 'trigger') checkTriggerCall(target.args, scopes, catalog, emit);
    else if (target.fnKind === 'notifyAdmin' || target.fnKind === 'raiseAdminAlert') checkAdminCall(target.fnKind, target.args, scopes, catalog, emit);
    else if (target.fnKind === 'serviceCreate') checkServiceCreateCall(target.args, scopes, catalog, emit);
  }, []);
  return hits;
}
function loadDeadBellBaseline(filePath = DEAD_BELL_BASELINE_PATH) {
  if (!fs.existsSync(filePath)) return { registryUnknownCategories: [], files: {} };
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    registryUnknownCategories: Array.isArray(parsed.registryUnknownCategories) ? parsed.registryUnknownCategories : [],
    files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
  };
}
function checkFileCapGrowth(file, kinds, baseKinds, out) {
  if (!kinds || typeof kinds !== 'object' || Array.isArray(kinds)) { out.push({ file, kind: '*', baseVal: 0, headVal: 1, reason: 'invalid file map' }); return; }
  for (const [kind, headVal] of Object.entries(kinds)) {
    const baseVal = Object.prototype.hasOwnProperty.call(baseKinds, kind) ? baseKinds[kind] : 0;
    if (!Number.isInteger(headVal) || headVal < 1) out.push({ file, kind, baseVal, headVal, reason: 'invalid non-positive cap' });
    else if (headVal > baseVal) out.push({ file, kind, baseVal, headVal, reason: 'cap increased' });
  }
}
function checkDeadBellBaselineGrowth(baseData, headData) {
  const out = [];
  const baseReg = new Set(Array.isArray(baseData?.registryUnknownCategories) ? baseData.registryUnknownCategories : []);
  for (const key of (Array.isArray(headData?.registryUnknownCategories) ? headData.registryUnknownCategories : [])) {
    if (typeof key !== 'string' || !key) out.push({ file: 'registryUnknownCategories', kind: String(key), baseVal: 0, headVal: 1, reason: 'invalid registry key' });
    else if (!baseReg.has(key)) out.push({ file: 'registryUnknownCategories', kind: key, baseVal: 0, headVal: 1, reason: 'new registry baseline entry' });
  }
  const baseFiles = baseData?.files || {};
  for (const [file, kinds] of Object.entries(headData?.files || {})) checkFileCapGrowth(file, kinds, baseFiles[file] || {}, out);
  return out;
}
function reportDeadBellViolations(relPath, src, catalog, baseline, scannedCounts = null, preAst = undefined) {
  const hits = checkDeadBellWiresInSource(relPath, src, catalog, preAst);
  if (!hits.length) return 0;
  if (hits.some((h) => h.parseError)) { console.error(`${relPath}:1  [no-dead-bell-wire]\n    ${hits[0].excerpt}\n    ${hits[0].message}\n`); return 1; }
  const byKind = new Map();
  for (const h of hits) { if (!byKind.has(h.kind)) byKind.set(h.kind, []); byKind.get(h.kind).push(h); }
  const fileCaps = baseline.files[relPath] || {};
  let violations = 0;
  for (const [kind, kindHits] of byKind.entries()) {
    if (scannedCounts) { if (!scannedCounts[relPath]) scannedCounts[relPath] = {}; scannedCounts[relPath][kind] = kindHits.length; }
    const cap = fileCaps[kind] || 0;
    if (kindHits.length > cap) {
      violations += 1;
      const sample = kindHits[0];
      console.error(`${relPath}:${sample.line}  [no-dead-bell-wire:${kind}]\n    ${sample.excerpt}\n    Found ${kindHits.length} '${kind}' hit(s) (baseline cap ${cap}). ${sample.message}\n`);
    }
  }
  return violations;
}
function reportStaleDeadBellBaseline(baseline, scannedCounts) {
  let violations = 0;
  for (const [file, caps] of Object.entries(baseline.files || {})) {
    for (const [kind, cap] of Object.entries(caps || {})) {
      const actual = scannedCounts[file]?.[kind] || 0;
      if (!Number.isInteger(cap) || cap < 1) {
        violations += 1;
        console.error(`${DEAD_BELL_BASELINE_REL}  [no-dead-bell-wire-invalid-cap]\n    ${file}.${kind}: invalid cap ${cap}\n`);
      } else if (actual < cap) {
        violations += 1;
        console.error(`${DEAD_BELL_BASELINE_REL}  [no-dead-bell-wire-stale-cap]\n    ${file}.${kind}: scanned ${actual} < baseline ${cap}\n    Lower or remove this cap in ${DEAD_BELL_BASELINE_REL} so retired dead-bell slots cannot be silently reused.\n`);
      }
    }
  }
  return violations;
}
module.exports = { DEAD_BELL_BASELINE_REL, DEAD_BELL_BASELINE_PATH, loadBellCatalog, loadBellCatalogFromSources, checkBellRegistryConsistency, checkDeadBellWiresInSource, loadDeadBellBaseline, checkDeadBellBaselineGrowth, reportDeadBellViolations, reportStaleDeadBellBaseline };
