// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import TreeShrubFieldGuide from './TreeShrubFieldGuide';
import reference from '../../../../server/config/tree-shrub-field-guide.json';
import protocols from '../../../../server/config/protocols.json';
import { protocolCompletionDefaultSelections } from '../../lib/protocol-completion-defaults';
afterEach(cleanup);
const guide = { ...protocols.tree_shrub.visits[0].fieldGuide, month: 'Jan', ...reference };

test('expands one product at a time and never offers the soil kit for granules', () => {
  render(<TreeShrubFieldGuide guide={guide} />);
  fireEvent.click(screen.getByRole('button', { name: /Snapshot 2.5TG/ }));
  const selector = screen.getByLabelText('Equipment for Snapshot 2.5TG');
  expect(within(selector).getAllByRole('option').map(x => x.textContent)).toEqual(['LESCO handheld · 5 lb', 'LESCO push · 50 lb']);
  fireEvent.change(selector, { target: { value: 'push' } });
  expect(screen.getByText(/092807/)).toBeTruthy();
  expect(screen.queryByText(/Calibration needed|Dial setting/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Merit 2F/ }));
  expect(screen.queryByLabelText('Equipment for Snapshot 2.5TG')).toBeNull();
  expect(within(screen.getByLabelText('Equipment for Merit 2F')).getAllByRole('option')).toHaveLength(1);
  expect(screen.getByRole('link', { name: /Envu/ }).getAttribute('href')).toContain('Merit_2F');
});

test('truck amounts switch with equipment and palm quantities remain pounds', () => {
  render(<TreeShrubFieldGuide guide={guide} mode="tech" />);
  expect(screen.getByText('≈ 5¼ fl oz')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /TriTek/ }));
  const equipment = screen.getByLabelText('Equipment for TriTek 1%');
  expect(equipment.value).toBe('flowzone');
  fireEvent.change(equipment, { target: { value: 'bg' } });
  expect(screen.getByLabelText('Mix size').value).toBe('bg');
  expect(screen.getByText('≈ 1½ fl oz')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Mix size'), { target: { value: 'bg' } });
  expect(screen.getByText('≈ 1½ fl oz')).toBeTruthy();
  // No 110 gal tank on shrubs (owner 2026-12-26).
  expect(within(screen.getByLabelText('Mix size')).getAllByRole('option').map(option => option.value)).toEqual(['bg', 'flowzone']);
  expect(within(equipment).getAllByRole('option').map(option => option.value)).toEqual(['bg', 'flowzone']);
  expect(screen.getByText('3.8 lb')).toBeTruthy();
  expect(screen.queryByText(/6x only|9x only|Look for scale/)).toBeNull();
});

test('suggested granular identities cannot inherit an unrelated catalog dose or tank total', () => {
  const response = { source: 'protocol_visit', programKey: 'tree_shrub', products: [{ id: 'palm', treeShrubKey: 'f8012', requiresDoseSelection: true }] };
  const rows = protocolCompletionDefaultSelections(response, [{ id: 'palm' }], () => ({ rate: 10, rateUnit: 'lb', totalAmount: 90, carrierGallons: 110 }));
  expect(rows[0]).toMatchObject({ rate: '', rateUnit: 'lb/palm', totalAmount: '', carrierGallons: '', amountUnit: 'lb' });
});

test('the 13-0-13 bed suggestion carries lb, never lb/palm, and no prefilled amount; Snapshot and palm units stay', () => {
  const build = () => ({ rate: 7.5, rateUnit: 'lb', totalAmount: 9, carrierGallons: 110 });
  const response = { source: 'protocol_visit', programKey: 'tree_shrub', products: [
    { id: 'orn', treeShrubKey: 'f13013', requiresDoseSelection: true },
    { id: 'snap', treeShrubKey: 'snapshot', requiresDoseSelection: true },
    { id: 'palm', treeShrubKey: 'f8012', requiresDoseSelection: true },
    { id: 'palm16', treeShrubKey: 'f0016', requiresDoseSelection: true },
  ] };
  const rows = protocolCompletionDefaultSelections(response, [{ id: 'orn' }, { id: 'snap' }, { id: 'palm' }, { id: 'palm16' }], build);
  expect(rows[0]).toMatchObject({ rate: '', totalAmount: '', totalAmountManual: false, rateUnit: 'lb', catalogRateUnit: 'lb', amountUnit: 'lb', carrierGallons: '', maxLabelRatePer1000: 7.5, requiresDoseSelection: true });
  expect(rows[1]).toMatchObject({ rate: '', rateUnit: 'lb', catalogRateUnit: 'lb', maxLabelRatePer1000: 4.6 });
  expect(rows[2]).toMatchObject({ rate: '', rateUnit: 'lb/palm', catalogRateUnit: 'lb/palm', maxLabelRatePer1000: null });
  expect(rows[3]).toMatchObject({ rate: '', rateUnit: 'lb/palm', catalogRateUnit: 'lb/palm' });
});

test('a September guide offers Snapshot, the summer palm feed and TriStar; Talus and Headway are gone', () => {
  const sep = protocols.tree_shrub.visits.find(v => v.month === 'Sep');
  const products = Object.fromEntries([...sep.fieldGuide.routine, ...sep.fieldGuide.conditional].map(r => [r.key, reference.products[r.key]]));
  render(<TreeShrubFieldGuide guide={{ ...sep.fieldGuide, month: 'Sep', ...reference, products }} />);
  expect(screen.getByRole('button', { name: /Snapshot 2.5TG/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /TriStar 8.5 SL/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Talus|Headway/ })).toBeNull();
});

test('the palm chart keeps the 105 divisor and says why (owner 2026-10-09)', () => {
  render(<TreeShrubFieldGuide guide={guide} />);
  expect(screen.getByText(/Canopy width² ÷ 105, rounded down\./)).toBeTruthy();
  expect(screen.getByText(/limit in the Sarasota County fertilizer codes\. Do not raise the rate\./)).toBeTruthy();
});

test('the Zylam tank amount is named foliar-only, so it is never read as the drench dose (Codex r5 #6200)', () => {
  const december = protocols.tree_shrub.visits.find(v => v.month === 'Dec');
  render(<TreeShrubFieldGuide guide={{ ...december.fieldGuide, month: 'Dec', ...reference }} mode="tech" />);
  const row = screen.getByRole('button', { name: /Zylam/ });
  expect(within(row).getByText(/^Foliar spray only: /)).toBeTruthy();
  // A mix with a check against it still shows its amount, with the warning beside it (owner 2026-11-26).
  cleanup();
  const warned = { ...reference.products, zylam: { ...reference.products.zylam, mixWarning: 'Label rate not yet verified' } };
  render(<TreeShrubFieldGuide guide={{ ...december.fieldGuide, month: 'Dec', ...reference, products: warned }} mode="tech" />);
  const warnedRow = screen.getByRole('button', { name: /Zylam/ });
  expect(within(warnedRow).getByText(/^Foliar spray only: /)).toBeTruthy();
  expect(within(warnedRow).getByText('Warning: Label rate not yet verified')).toBeTruthy();
  // A product with no mix at all (no number exists) still shows its summary.
  cleanup();
  const held = { ...reference.products, zylam: { ...reference.products.zylam, mix: null, summary: 'See the product label for the mix' } };
  render(<TreeShrubFieldGuide guide={{ ...december.fieldGuide, month: 'Dec', ...reference, products: held }} mode="tech" />);
  expect(within(screen.getByRole('button', { name: /Zylam/ })).getByText('See the product label for the mix')).toBeTruthy();
});

test('palm-type table lists every palm, says type does not change price or fertilizer, and cites UF', () => {
  render(<TreeShrubFieldGuide guide={guide} mode="tech" />);
  const section = screen.getByTestId('palm-types');
  expect(within(section).getAllByRole('row')).toHaveLength(reference.palmTypes.rows.length + 1);
  expect(within(section).getByRole('rowheader', { name: /Queen palm/ })).toBeTruthy();
  expect(within(section).getByRole('rowheader', { name: /Other \/ not sure/ })).toBeTruthy();
  expect(within(section).getByText(/does not change the plan price or the fertilizer/)).toBeTruthy();
  // The counting rule and the soil-first feeding rule sit above the table.
  expect(within(section).getByText(reference.palmTypes.countNote)).toBeTruthy();
  expect(within(section).getByText(reference.palmTypes.feedingNote)).toBeTruthy();
  expect(within(section).getByRole('link', { name: /PP163/ }).getAttribute('href')).toBe('https://edis.ifas.ufl.edu/publication/PP163');
});

test('no palm-type table when the visit carries none', () => {
  render(<TreeShrubFieldGuide guide={{ ...guide, palmTypes: null }} />);
  expect(screen.queryByTestId('palm-types')).toBeNull();
});

// The server's month payload (tree-shrub-field-guide.js): each visit line's rows, routine first, with the line's condition.
const monthGuide = (index) => {
  const visit = protocols.tree_shrub.visits[index];
  const lines = [...visit.fieldGuide.routine.map(line => ['Routine when due', line]), ...visit.fieldGuide.conditional.map(line => ['If you find', line])];
  return { ...visit.fieldGuide, month: visit.month, ...reference,
    mixRates: lines.flatMap(([title, line]) => reference.products[line.key].mixRates.map(row => ({ ...row, condition: `${title}: ${line.where}` }))) };
};
const mixTableOf = () => screen.getByText('Mix Amounts').parentElement.querySelector('table');

test("the month's Mix Amounts table sizes each tank from the card's equipment, shows doses as written and each line's condition", () => {
  render(<TreeShrubFieldGuide guide={monthGuide(0)} />);
  const table = mixTableOf();
  // The card's own tanks, no 110 gal one (owner 2026-12-26).
  expect(within(table).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Product', 'B&G · 1 gal', 'FlowZone · 4 gal', 'Spray volume, placement, limit']);
  const row = (where) => within(table).getByText(where).closest('tr');
  // TriStar aphids: one label rate (4 fl oz per 100 gal) times 1 and 4 gal.
  expect(within(row('Aphids')).getAllByRole('cell').slice(0, 2).map(cell => cell.lastChild.textContent)).toEqual(['0.04 fl oz (1.2 mL)', '0.16 fl oz (4.7 mL)']);
  expect(within(row('Aphids')).getByText('If you find: Whitefly, mealybug, aphid or soft scale, live finds')).toBeTruthy();
  // Merit: a soil drench by trunk or shrub size, never a tank amount.
  const merit = row('Soil drench, FlowZone soil injector');
  expect(within(merit).getAllByRole('cell').slice(0, 2).map(cell => cell.textContent)).toEqual(['—', '—']);
  expect(within(merit).getByText(/per inch of trunk diameter, or per foot of shrub height/)).toBeTruthy();
  // Snapshot and the palm fertilizer: a rate per area or plant and the hand-spread note.
  expect(within(row('Planting beds, before weeds germinate')).getByText(/2\.3, 3\.45 or 4\.6 lb per 1,000 sq ft/)).toBeTruthy();
  expect(within(row('Palms, beds, trees and larger shrubs')).getByText(/spread by hand/)).toBeTruthy();
  // Sequestar: its verified label dose, never "Label rate not on file".
  const sequestar = row('Iron chlorosis only: root zone, then irrigate in');
  expect(within(sequestar).getByText(/up to 2 oz per inch of trunk diameter/)).toBeTruthy();
  expect(within(sequestar).queryByText('Label rate not on file')).toBeNull();
});

test('a product with no verified label rate (June copper) shows "Label rate not on file" and no amount', () => {
  render(<TreeShrubFieldGuide guide={monthGuide(5)} />);
  const copper = within(mixTableOf()).getByText('Disease, only with the exact product').closest('tr');
  expect(within(copper).getByText('Label rate not on file')).toBeTruthy();
  expect(within(copper).getAllByRole('cell').slice(0, 2).map(cell => cell.textContent)).toEqual(['—', '—']);
  expect(within(copper).queryByText(/\d+(\.\d+)? (fl oz|oz|lb)/)).toBeNull();
});

// The stop panel has no wide table: every line of the month's table must still be on its product.
test.each(protocols.tree_shrub.visits.map((visit, index) => [visit.month, index]))('the %s stop card shows every product rate and warning without a table', (_month, index) => {
  const month = monthGuide(index);
  const mixRates = month.mixRates.map((row, i) => ({ ...row, labelWarning: `Fixture warning ${i}.` }));
  render(<TreeShrubFieldGuide guide={{ ...month, mixRates }} mode="tech" />);
  expect(screen.queryByText('Mix Amounts')).toBeNull();
  for (let i = 0; i < mixRates.length; i += 1) expect(screen.getByText(new RegExp(`Fixture warning ${i}\\.`))).toBeTruthy();
  for (const button of screen.getAllByRole('button')) expect(button.textContent).toMatch(/\d|canopy chart|Dose by plant size|Label rate not on file/);
});

test('a stop card names each place Zylam goes with its own dose', () => {
  render(<TreeShrubFieldGuide guide={monthGuide(11)} mode="tech" />);
  const zylam = screen.getByRole('button', { name: /Zylam/ });
  expect(within(zylam).getByText(/^Foliar spray only: /)).toBeTruthy();
  expect(within(zylam).getByText(/0\.18 to 0\.4 fl oz per foot of height/)).toBeTruthy();
  expect(within(zylam).getByText(/0\.18 to 0\.8 fl oz per inch DBH/)).toBeTruthy();
});

test('on a stop, a single rate is never rounded under the label (TriStar aphids 0.16 fl oz)', () => {
  render(<TreeShrubFieldGuide guide={monthGuide(0)} mode="tech" />);
  expect(screen.getByRole('button', { name: /TriStar/ }).textContent).toContain('0.16 fl oz');
});

test.each(['tech', 'admin'])('the %s guide lists the tools of the visit, with the wand only if it is fitted', (mode) => {
  render(<TreeShrubFieldGuide guide={{ ...monthGuide(0), visitTools: reference.visitTools }} mode={mode} />);
  const useOf = (tool) => screen.getByText(tool).nextSibling.textContent;
  expect(useOf('FlowZone 4 gal, #2 or #3')).toMatch(/Never #1/);
  expect(useOf('Pulmic 16.4 ft wand (optional)')).toMatch(/if it is fitted to the FlowZone\. Keep the FlowZone at 70 psi or less.* power lines: it contains carbon/);
  expect(JSON.stringify(reference.visitTools)).not.toMatch(/110|tank #/i);
});

// Every product cleared, as on a live card.
const cleared = Object.values(reference.products).map((product, i) => ({ id: String(i), name: product.name, verdict: 'ok' }));
const foldOf = (title) => screen.getByText(title, { selector: 'summary span' }).closest('details');

test('a stop leads with what not to do, keeps safety open, and folds the "if you find" work and palm reference', () => {
  const month = monthGuide(11);
  render(<TreeShrubFieldGuide guide={month} mode="tech" safetyRules={protocols.tree_shrub.safety_rules} products={cleared} />);
  const text = screen.getByTestId('tree-shrub-field-guide').textContent;
  const order = [month.dont[0], 'Routine when due', protocols.tree_shrub.safety_rules[0], 'If you find', 'Palm types'].map(part => text.indexOf(part));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order[0]).toBeGreaterThan(-1);
  expect(screen.getByText(protocols.tree_shrub.safety_rules[0]).closest('details')).toBeNull();
  for (const title of ['If you find', 'Palm chart', 'Palm types']) expect(foldOf(title).open).toBe(false);
});

test('the "if you find" work starts open when a product in it has a warning', () => {
  const month = monthGuide(11);
  const mixRates = month.mixRates.map(row => (row.product === reference.products.zylam.name ? { ...row, labelWarning: 'Fixture hold.' } : row));
  render(<TreeShrubFieldGuide guide={{ ...month, mixRates }} mode="tech" products={cleared} />);
  expect(foldOf('If you find').open).toBe(true);
});

test('a dose listed by place reads one line per place, with no word lost', () => {
  const month = monthGuide(11);
  render(<TreeShrubFieldGuide guide={month} mode="tech" products={cleared} />);
  const palm = screen.getByRole('button', { name: /LESCO 8-0-12/ });
  expect(within(palm).getByText('lb per palm from the canopy chart.')).toBeTruthy();
  expect(within(palm).getByText(/^1 to 1¼ lb per 100 sq ft \(Waves cap: .*over it\)\.$/)).toBeTruthy();
  const dose = month.mixRates.find(row => row.product === reference.products.f8012.name).dose;
  expect(palm.textContent.replace(/\s/g, '')).toContain(dose.replace(/\s/g, ''));
});
