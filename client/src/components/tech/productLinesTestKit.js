// client/src/components/tech/productLinesTestKit.js
// Test helpers for the completion sheets' product lines (ProductList.jsx) and the search bar that adds to them.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { fieldName } from '../../lib/field-names';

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
  const own = searchProducts(text);
  // Another service's product waits behind More.
  const more = own && within(own).queryAllByRole('button', { name: nameRe(name) }).length ? null : screen.queryByRole('button', { name: 'More products' });
  if (more) fireEvent.click(more);
  fireEvent.click(optionIn(more ? screen.getByRole('group', { name: 'Matching products' }) : own, name));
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
  // Its exact amount: behind "Different mix", or a tap on the amount itself (AmountTile.jsx).
  const more = mix && within(line).queryByRole('button', { name: /^(Different mix|Change amount)$/ });
  if (more) fireEvent.click(more);
  return line;
}

/** The amount box in a line that is already in hand, opened with a tap on its amount when the sheet worked the amount out. */
export function amountIn(line) {
  const tap = !within(line).queryByLabelText('How much?') && within(line).queryByRole('button', { name: 'Change amount' });
  if (tap) fireEvent.click(tap);
  return within(line).getByLabelText('How much?');
}

/** One tap on the product itself: off the visit, or back on it. */
export const tapProduct = (name) => fireEvent.click(within(productLine(name)).getAllByRole('button')[0]);

const boxIn = (line, label) => within(line).queryByLabelText(label);
/** A line's amount, unit and rate boxes (the line is opened first). Null when the line has no such box. */
export const amountBox = (name) => boxIn(openLine(name, { mix: true }), /^(Amount|How much\?)$/);
export const unitBox = (name) => boxIn(openLine(name, { mix: true }), `Unit for ${name}`);
export const rateBox = (name) => boxIn(openLine(name, { mix: true }), 'Rate');

/** Takes a product off the visit: from its line, or on a pest visit with one tap on the product. */
export function dropProduct(name) {
  const line = openLine(name);
  fireEvent.click(within(line).queryByRole('button', { name: /^(Didn’t use|Remove)$/ }) || within(line).getAllByRole('button')[0]);
}

/** One tap on a spray's gallons (PestProductLines). */
export const tapGallons = (name, gallons) => fireEvent.click(within(within(productLine(name)).getByRole('group', { name: 'Gallons sprayed' })).getByRole('button', { name: gallons }));

/** Gallons that have no button: Other, then the number. */
export function typeGallons(name, gallons) {
  tapGallons(name, 'Other');
  fireEvent.change(within(productLine(name)).getByRole('spinbutton', { name: 'Gallons sprayed' }), { target: { value: gallons } });
}

/** A re-service opens blank: taps the gallons a typical home's two tanks take. Does nothing on a sheet that opened with its plan. */
export function sprayBothTanks() {
  for (const [name, gallons] of [['Taurus SC', '¾'], ['LESCO Crosscheck Plus', '2']]) {
    const line = screen.queryByRole('group', { name });
    if (line && within(line).getAllByRole('button')[0].textContent.includes('How much?')) tapGallons(name, gallons);
  }
}

// ── the lawn sheet's product tabs (LawnProductTabs.jsx) ──
/** Waits for the lawn's size: its own request, answered after the sheet is up. Until then a tapped product has no amount. */
export async function lawnSizeRead(request) {
  const reads = () => request.mock.calls.flatMap(([path], i) => (path.endsWith('/property-areas') ? [request.mock.results[i].value] : []));
  await waitFor(() => { if (!reads().length) throw new Error('The lawn size was not asked for'); });
  await act(async () => { await Promise.allSettled(reads()); });
}
/** The names a tab shows, in order. */
export const productNames = () => [...document.querySelectorAll('.tech-product-row .tech-visit-product-name')].map((el) => el.textContent);
const cardNow = (name) => [...document.querySelectorAll('.tech-product-row')].find((el) => el.querySelector('.tech-visit-product-name').textContent === fieldName(name)) || null;
/** The card of a product in whichever tab it is in (its tab stays open), or null. */
export function productCard(name) {
  for (const tab of within(screen.getByRole('tablist', { name: 'Products' })).getAllByRole('tab')) {
    if (cardNow(name)) break;
    fireEvent.click(tab);
    const fold = cardNow(name) ? null : screen.queryByRole('button', { name: /^Not in stock/ });
    if (fold?.getAttribute('aria-expanded') === 'false') fireEvent.click(fold);
  }
  return cardNow(name);
}
const cardTile = (name) => within(productCard(name)).getAllByRole('button')[0];
export const tapCard = (name) => fireEvent.click(cardTile(name));
export const surfactantBox = (name) => within(productCard(name)).queryByRole('switch');
/** Whether the lawn visit has the product: its card is picked. */
export const onLawnVisit = (name) => !!productCard(name) && cardTile(name).getAttribute('aria-pressed') === 'true';
/** What a picked card says went down: "6.4 fl oz", or "How much?". */
export const cardAmount = (name) => productCard(name).querySelector('.tech-product-row-amount').textContent;
/** The lawn's own square feet: with the fertilizers only. */
export function lawnSizeBox() {
  fireEvent.click(screen.getByRole('tab', { name: /^Fertilizer/ }));
  return screen.getByLabelText('Lawn (sq ft)');
}
/** The square feet a product's own tank went on, in its section. */
export function sqftTreated(name) {
  productCard(name);
  return screen.getByLabelText(/^Sq ft treated/);
}
/** The block with a product's amount, in its tab. */
export function amountBlock(name) {
  productCard(name);
  return screen.queryByRole('group', { name: `Amount of ${name}` });
}
/** The box a product's amount is typed in. */
export const amountField = (name) => within(amountBlock(name)).getByLabelText(fieldName(name));
export const typeAmount = (name, value) => fireEvent.change(amountField(name), { target: { value } });
/** How an added product went down: its dropdown, or null when it is not asked. */
export const howSelect = (name) => productCard(name) && screen.queryByRole('combobox', { name: `Method for ${name}` });
/** What the sheet says of a product on the visit, under the tabs, whichever tab is open. */
export const lawnNotes = (name) => screen.queryAllByRole('status').map((el) => el.textContent).filter((text) => text.startsWith(`${fieldName(name)}: `)).map((text) => text.slice(fieldName(name).length + 2));
