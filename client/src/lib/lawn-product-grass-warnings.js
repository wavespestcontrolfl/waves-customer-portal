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

function dedupeCarpetgrassMessage(rule, message, skipCarpetgrass) {
  if (!skipCarpetgrass || rule.key !== 'celsius_wg') return message;
  return message
    .replace(/\s*Celsius WG kills carpetgrass\. Do not spray on carpetgrass patches\.\s*/gi, ' ')
    .replace(/\s*and kills carpetgrass\b/gi, '')
    .replace(/\s+([.,])/g, '$1')
    .trim();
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
    const msg = dedupeCarpetgrassMessage(rule, String(rule.message).trim(), skipCarpetgrass);
    if (!msg || seen.has(msg)) continue;
    seen.add(msg);
    messages.push(msg);
  }
  return messages;
}

/** Whether the summer fertilizer ban (server/services/lawn-nitrogen-ban.js) covers a product. */
export const nitrogenBanCovers = (ban, productName) => matchesRule(ban, String(productName || ''));
