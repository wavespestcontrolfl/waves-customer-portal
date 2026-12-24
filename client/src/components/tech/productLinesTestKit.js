// client/src/components/tech/productLinesTestKit.js
// Test helpers for the completion sheets' product lines (ProductList.jsx) and the search bar that adds to them.
import { fireEvent, screen, within } from '@testing-library/react';

const nameRe = (name) => (name instanceof RegExp ? name : new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`));

/** Types in the Products bar; the matching products, or null. */
export function searchProducts(text) {
  fireEvent.change(screen.getByLabelText('Search products'), { target: { value: text } });
  return screen.queryByRole('group', { name: 'Matching products' });
}

const optionIn = (group, name) => within(group).getAllByRole('button', { name: nameRe(name) })[0];

/** Adds a product from the Products bar, by its name or a pattern that starts with it. */
export function pickProduct(name) {
  const text = name instanceof RegExp ? name.source.replace(/^\^/, '').replace(/\\b.*$/, '').replace(/\\/g, '') : name;
  fireEvent.click(optionIn(searchProducts(text), name));
}

export const productLine = (name) => screen.getByRole('group', { name });

/** Whether a product counts as used: a line that is off says so in its label ("not used", "Tap if applied"). */
export const isOnVisit = (name) => !within(productLine(name)).getAllByRole('button')[0].hasAttribute('aria-label');

/** Opens a product's line (if it is shut) and answers it. `mix`: its exact amount and rate too. */
export function openLine(name, { mix = false } = {}) {
  const line = productLine(name);
  const [tile] = within(line).queryAllByRole('button');
  // A weed mix's product (WeedMixCard) sits open on its card: no line of its own to tap.
  if (tile?.getAttribute('aria-expanded') === 'false') fireEvent.click(tile);
  const more = mix && within(line).queryByRole('button', { name: 'Different mix' });
  if (more) fireEvent.click(more);
  return line;
}

const boxIn = (line, label) => within(line).queryByLabelText(label);
/** A line's amount, unit and rate boxes (the line is opened first). Null when the line has no such box. */
export const amountBox = (name) => boxIn(openLine(name, { mix: true }), 'Amount');
export const unitBox = (name) => boxIn(openLine(name, { mix: true }), `Unit for ${name}`);
export const rateBox = (name) => boxIn(openLine(name, { mix: true }), 'Rate');

/** Takes a product off the visit from its line. */
export function dropProduct(name) {
  fireEvent.click(within(openLine(name)).getByRole('button', { name: /^(Didn’t use|Remove)$/ }));
}
