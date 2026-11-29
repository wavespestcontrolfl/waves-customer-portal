// Pure client helper matching server-resolved grass/product label rules against
// product names on lawn tech completion sheets. Never throws.

function matchesRule(rule, productName) {
  if (!rule?.pattern || !rule?.message) return false;
  try {
    return new RegExp(rule.pattern, 'i').test(productName);
  } catch {
    return false;
  }
}

function shouldSkipCarpetgrass(rule, message, skipCarpetgrass) {
  return Boolean(skipCarpetgrass && rule.key === 'celsius_wg' && /carpetgrass/i.test(message) && !/bahiagrass/i.test(message));
}

export function grassWarningsForProduct(grassProductWarnings, productName, { skipCarpetgrass = false } = {}) {
  const rules = grassProductWarnings?.rules;
  if (!Array.isArray(rules) || typeof productName !== 'string' || !productName.trim()) {
    return [];
  }
  const seen = new Set();
  const messages = [];
  for (const rule of rules) {
    if (!matchesRule(rule, productName)) continue;
    const msg = String(rule.message).trim();
    if (!msg || seen.has(msg) || shouldSkipCarpetgrass(rule, msg, skipCarpetgrass)) continue;
    seen.add(msg);
    messages.push(msg);
  }
  return messages;
}
