// Suggestions may be partial. Only an explicit selection or a unique full name
// can open a product. Keep grades, decimals and formulation codes distinct.
const norm = s => String(s || "").toLowerCase().trim().replace(/[?]+$/, "").replace(/\s+/g, " ");
const intent = /\b(?:what(?:'s| is)|show me|how much|mix(?:ing)?|rates?|dos(?:age|e)|label|sds|msds|safety|ppe)\b/g;
const withoutIntent = s => norm(s.replace(intent, " "));
const includesName = (query, name) => (" " + query + " ").includes(" " + name + " ");

export function productSearch(products, query) {
  const text = norm(query);
  const needle = withoutIntent(text);
  if (!needle) return [];
  const named = products.filter(p => includesName(text, norm(p.product)));
  if (named.length) return named;
  const prefix = needle.replace(/^(?:for|of) /, "").replace(/^epa /, "").split(/\s+(?:for|on|with|using|in)\s+/)[0];
  if (!prefix) return [];
  return products.filter(p => norm(p.product).includes(prefix) || norm(p.searchAlias).includes(prefix) || norm(p.epa) === prefix);
}

export function namedProduct(products, query) {
  if (products.length !== 1) return null;
  const p = products[0];
  return includesName(norm(query), norm(p.product)) ? p : null;
}

function qualifiers(query, product) {
  const q = norm(query);
  const name = norm(product);
  if (!includesName(q, name)) return withoutIntent(q);
  const [before, ...after] = (" " + q + " ").split(" " + name + " ");
  return withoutIntent(before.replace(/ (?:for|of)$/, "") + " " + after.join(" " + name + " "));
}

function hasTerm(value, term) {
  return String(value || "").split(/[,;\n]/).some(v => norm(v) === term);
}

// Match every qualifier against the SAME reviewed direction. Reject unknown
// terms, calculations, negation and partial pest names. Never search quote text.
function matchesDirection(direction, rest) {
  if (!rest) return true;
  if (/\d|\b(?:except|not|without|avoid|no|never)\b/.test(rest)) return false;
  const parts = rest.split(/\b(on|in|with|using|for)\b/);
  const fields = { on: "useSite", in: "useSite", with: "method", using: "method", for: "targets" };
  if (parts[0] && !["targets", "useSite", "method"].some(k => hasTerm(direction[k], parts[0].trim()))) return false;
  for (let i = 1; i < parts.length; i += 2) {
    const term = parts[i + 1].trim();
    if (!term || !hasTerm(direction[fields[parts[i]]], term)) return false;
  }
  return true;
}

export function matchingProducts(products, question) {
  if (!question) return products;
  const named = products.filter(p => includesName(norm(question), norm(p.product)));
  const scope = named.length ? named : products;
  return scope.map(p => {
    const rest = qualifiers(question, p.product);
    const directions = (p.directions || []).filter(d => matchesDirection(d, rest));
    return { ...p, directions, noMatch: Boolean(rest && p.directions?.length && !directions.length) };
  });
}
