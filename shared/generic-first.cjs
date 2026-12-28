'use strict';
// The two names on a protocol line or truck card: the approved generic first, its brand as the backup (owner 2026-12-28). Words only: the
// line's product, its rate, its EPA number and what a visit logs stay the brand row's.

// The brand stays first: Asenra comes by special request only, and Headway's lines print Headway's rate, which is not Strobe Pro's.
const BRAND_FIRST = new Set(['Atticus Asenra SC', 'Quali-Pro Strobe Pro SC']);

// { name, tag, swapped }: `tag` is the quiet part after the name, '' without one. "formerly X" is an old name, not a second product.
function genericFirst(product, generic) {
  const other = String(generic || '').trim();
  if (!other) return { name: product, tag: '', swapped: false };
  if (/^formerly\b/i.test(other)) return { name: product, tag: ` (${other})`, swapped: false };
  if (BRAND_FIRST.has(other)) return { name: product, tag: ` (or ${other})`, swapped: false };
  const backup = String(product).replace(/ \([^()]*\)$/, ''); // no brackets inside the brackets: "Artavia 2 SC (Azoxy)"
  return { name: other, tag: ` (or ${backup})`, swapped: true };
}

module.exports = { BRAND_FIRST, genericFirst };
