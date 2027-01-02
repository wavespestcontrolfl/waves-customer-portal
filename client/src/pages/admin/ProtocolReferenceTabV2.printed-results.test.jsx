// @vitest-environment jsdom
// What the Calculator prints, word for word, for a spread of inputs: every amount, rate, unit, product name, warning and step.
// Recorded on the code before the 2027-01 look change, so a change of look cannot change a figure. Only a heading may change its
// capitals: the headings below read the same here in either case. Made-up products and amounts.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ProtocolReferenceTabV2, { ProtocolMixCard } from './ProtocolReferenceTabV2';

const HEADINGS = ['Selected area', 'Tank coverage', 'Material cost', 'Area mix', 'Label / safety', 'Treatment area', 'Tier legend',
  'Primary applications', 'Conditional / spot treatments', 'Secondary / conditional', 'Task / scout'];
const printed = (container) => HEADINGS.reduce(
  (text, heading) => text.replace(new RegExp(heading.replace(/[/]/g, '\\/'), 'gi'), `[${heading}]`),
  // one line per element with words of its own, so a figure cannot move to another line unseen
  [...container.querySelectorAll('*')].filter((el) => [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim()))
    .map((el) => el.textContent.replace(/\s+/g, ' ').trim()).join('\n'),
);

const product = (id, name, more) => ({ id, name, activeIngredient: `Sample active ${id}`, ...more });
const ITEMS = [
  { raw: 'SAMPLE Herbicide WG 0.085 oz/1K', matched: true, selected: true, conditional: false,
    product: product('p1', 'SAMPLE Herbicide WG', { groups: { hrac: '2' }, reiHours: 12, rainfastMinutes: 240, excludedTurfSpecies: ['Bahia'], requiresSurfactant: true, epaRegNumber: '99999-101' }),
    jobMix: { amount: 0.85, amountUnit: 'oz', ratePer1000: 0.085, rateUnit: 'oz', materialCost: 21.456, materialCostSource: 'inventory' },
    fullTankMix: { amount: 4.675, amountUnit: 'oz', carrierGallons: 110 } },
  { raw: 'Example Fungicide SC if disease shows', matched: true, selected: false, conditional: true,
    product: product('p2', 'Example Fungicide SC', { groups: { frac: '3+11' } }),
    plannedMix: { amount: 30.12345, amountUnit: 'fl oz', ratePer1000: 3, rateUnit: 'fl oz', materialCost: 0 },
    plannedFullTankMix: { amount: 1234.5, amountUnit: 'fl oz', carrierGallons: 99.99 } },
  { raw: 'Scout for chinch bugs', matched: false, taskLine: true },
  { raw: 'Unknown line', matched: false },
  { raw: 'Spot Product WDG', matched: true, selected: true, product: product('p3', 'Spot Product WDG', { reiHours: 4 }),
    spot: { reference: 'Label rate 0.29 oz per 1,000 sq ft', note: 'Spot: enter the area treated.' }, unavailable: { reason: 'Not on hand.' } },
];
const SMALL = { tankCapacityGal: 4, carrierGalPer1000: 1.5, systemName: 'Sample backpack', tankCoverageSqft: 2666.6667 };
const BIG = { tankCapacityGal: 110, carrierGalPer1000: 2, systemName: 'Sample tank 110', tankCoverageSqft: 55000 };
const plan = (more) => ({
  visit: { visit: 3, objective: 'Sample objective for the visit.' }, month: 'March', items: ITEMS, selectedItems: [ITEMS[0], ITEMS[4]], equipment: BIG, areaSqft: 10000,
  warnings: [{ code: 'heat_limit', message: 'Do not spray above 90 F.' }, { code: 'n', severity: 'note', message: 'Each tank is calibrated on its own.' }], blocks: [],
  mixingOrder: [{ step: 1, productId: 'p1', productName: 'SAMPLE Herbicide WG', instruction: 'Fill half, add 4.675 oz, agitate.' }, { step: 2, productId: 'p3', productName: 'Spot Product WDG', instruction: 'Add last.' }],
  materialCostSummary: { total: 1021.456, pricedLineCount: 1, selectedLineCount: 2 }, ...more,
});
const CASES = {
  'big tank, 10,000 sq ft': plan(),
  'small tank, 2,345.678 sq ft': plan({ equipment: SMALL, areaSqft: 2345.678 }),
  'no area and nothing priced': plan({ areaSqft: 0, materialCostSummary: { pricedLineCount: 0 } }),
  'no area sent': plan({ areaSqft: null, materialCostSummary: undefined }),
  'no sprayer picked': plan({ equipment: null, items: [ITEMS[3]], mixingOrder: [] }),
  'blocked mix': plan({ blocks: [{ code: 'alone', productId: 'p1', message: 'SAMPLE Herbicide WG is applied alone.' }], mixingOrder: [] }),
  'technician, no prices': plan({ viewerRole: 'technician', materialCostSummary: undefined }),
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(Object.entries(CASES))('mix card: %s', (_name, input) => {
  const { container } = render(<ProtocolMixCard plan={input} selectedConditionalIds={[]} onToggleConditional={() => {}} />);
  expect(printed(container)).toMatchSnapshot();
});

const ok = (data) => ({ ok: true, json: async () => data });
const TANKS = [
  { id: 'c1', equipment_system_id: 'tank1', system_name: 'Sample tank 110', tank_capacity_gal: 110, carrier_gal_per_1000: '2.000' },
  { id: 'c2', equipment_system_id: 'pack', system_name: 'Sample backpack', tank_capacity_gal: 4, carrier_gal_per_1000: '1.500' },
];
const PROGRAM = { name: 'Sample Pest Protocol', safety_rules: ['Keep pets inside until dry.'], visits: [
  { visit: 1, month: 'Any', visit_type: 'First visit', main_goal: 'Knock down', primary: 'SAMPLE Spray SC: 0.8 fl oz/gal ($4.68)\n⚠ Example Dust ($1.91+$21.79)', secondary: 'Example Bait only if seen ($2.50 est)',
    material_cost: 28.38, conditional_cost: 1.25, labor_cost: 'inspection', tier_4x: true, tier_6x: false, notes: 'Weather below 50 F: wait. Call first.' },
  { visit: 2, month: 'Any', visit_type: 'Follow-up', primary: 'SAMPLE Spray SC', material_cost: 'per_palm', labor_cost: 35, tier_4x: false, tier_6x: true },
] };
const serve = (viewerRole) => vi.stubGlobal('fetch', vi.fn(async (input) => {
  const url = String(input);
  if (url.endsWith('/programs')) return ok({ lawn: { tracks: [{ key: 'st_augustine', name: 'Lawn', visits: 12 }] }, programs: [{ key: 'pest', name: 'Pest Control Protocol', visits: 2 }] });
  if (url.includes('program=pest')) return ok({ viewerRole, program: PROGRAM });
  if (url.includes('/programs?')) return ok({ viewerRole, track: { visits: [] } });
  if (url.includes('/calibrations')) return ok({ calibrations: TANKS });
  const query = new URLSearchParams(url.split('?')[1]);
  return ok(plan({ viewerRole, areaSqft: Number(query.get('lawnSqft')), equipment: query.get('equipmentSystemId') === 'pack' ? SMALL : BIG }));
}));
const mixRequests = () => fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/lawn-mix'))
  .map((url) => { const query = new URLSearchParams(url.split('?')[1]); query.delete('month'); return query.toString(); });

it.each([['office', undefined], ['technician', 'technician']])('the whole Calculator, %s: what it asks for and what it prints', async (_who, viewerRole) => {
  serve(viewerRole);
  const { container } = render(<ProtocolReferenceTabV2 />);
  fireEvent.click(await screen.findByRole('button', { name: /Application details/ }));
  const sprayer = container.querySelector('select');
  await waitFor(() => expect(sprayer.options).toHaveLength(3));
  expect(container.querySelector('input[type="number"]').value).toBe('10000');
  expect(printed(container)).toMatchSnapshot('10,000 sq ft');

  await act(async () => fireEvent.change(container.querySelector('input[type="number"]'), { target: { value: '3250' } }));
  await act(async () => fireEvent.change(container.querySelector('select'), { target: { value: 'pack' } }));
  await waitFor(() => expect(container.textContent).toContain('3,250 sq ft'));
  expect(printed(container)).toMatchSnapshot('3,250 sq ft, backpack');
  expect(mixRequests()).toMatchSnapshot('requests');

  fireEvent.click(screen.getByRole('option', { name: /^Pest/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'View full calendar' }));
  expect(printed(container)).toMatchSnapshot('pest program and its calendar');
});
