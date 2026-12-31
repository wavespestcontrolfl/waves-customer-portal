// @vitest-environment jsdom
// The talk-first pest sheet (owner 2026-12-26): it opens on the usual mix, reads the note when the technician leaves the box,
// and lists what was said, sized for the home's linear feet. docs/design/decisions/2026-12-26-talk-first-pest-products.md
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));
const mic = { props: null };
vi.mock('./DictationButton', () => ({ default: (props) => { mic.props = props; return <button type="button">Talk about the visit</button>; } }));

import FastCompleteSheet from './FastCompleteSheet';
import { CustomerHomeSection } from './FastCompleteReport';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); mic.props = null; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const CATALOG = [
  { id: 'taurus', name: 'Taurus SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'cross', name: 'LESCO Crosscheck Plus', category: 'Insecticide' },
  { id: 'surf', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
  { id: 'gel', name: 'Advion Ant Bait Gel', category: 'Bait', formulation: 'gel bait', default_unit: 'g', inventory_unit: 'g' },
];
const VISIT = {
  id: 'svc-1', customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-1',
  serviceType: 'Quarterly Pest Control', scheduledDate: '2026-10-01', address: { line1: '123 Main St' },
  serviceKey: 'pest_general_quarterly', status: 'confirmed', isCallback: false, isRecurring: true,
};
const said = (productId, heard, more = {}) => ({ productId, heard, amount: null, unit: null, method: '', sameAsLast: false, ...more });
const SPRAYS = [said('taurus', 'Taurus'), said('cross', 'Crosscheck')];
const GEL_FIVE = said('gel', '5 grams of the Advion gel', { amount: 5, unit: 'g', method: 'bait_placement' });

function makeRequest({ products = [], unclear = [], context = {}, visit = VISIT, fail = false } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, body: typeof options?.body === 'string' ? JSON.parse(options.body) : null });
    const bare = path.split('?')[0];
    if (bare.endsWith('/pest-recap/context')) return { ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, year: 2026 }, reportFlow: true, oneTap: true, service: visit, products: CATALOG, ...context };
    if (bare.endsWith('/tech-rating-allowed')) return { allowed: true, firstVisit: false, scaleLabels: null };
    if (bare.endsWith('/tech-tips')) return { available: false };
    if (bare.endsWith('/blog-posts')) return { available: false, posts: [] };
    if (bare.endsWith('/photos')) return { photos: [] };
    if (bare.endsWith('/treatment-zone')) return { enabled: true, treatmentZone: null };
    if (bare === '/admin/schedule/generate-report') return { report: "WHAT WE FOUND\nAnts.\n\nWHAT WE DID AND WHY\nWe treated.\n\nWHAT TO EXPECT\nFewer.\n\nWHAT'S NEXT\nWipe." };
    if (bare.endsWith('/voice-facts')) return { available: true, status: 'read', areas: ['Outside'], pests: ['ants'] };
    if (bare.endsWith('/voice-fill/products')) {
      if (fail) throw new Error('down');
      return { enabled: true, available: true, status: 'read', products, unclear };
    }
    if (bare.endsWith('/complete')) return { success: true };
    return {};
  });
  request.reads = () => calls.filter((c) => c.path.endsWith('/voice-fill/products'));
  request.calls = calls;
  return request;
}
const SERVICE = { id: 'svc-1', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', address: '123 Main St', timeLabel: '9:00 AM', reportFlow: true, traceEligible: true, technicianName: 'Adam' };
async function open(request, props = {}) {
  render(<FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} onCompleted={() => {}} voiceFillEnabled {...props} />);
  return screen.findByLabelText('Tell me about the visit');
}
function say(box, text) {
  fireEvent.change(box, { target: { value: text } });
  fireEvent.blur(box);
}
const line = (name) => screen.queryByRole('group', { name });

const MIX_NAMES = ['Taurus SC', 'LESCO Crosscheck Plus', 'LESCO 90/10 Nonionic Surfactant'];
const mixOn = () => MIX_NAMES.filter((name) => line(name));

test('opens on the usual mix, sized for the home, with nothing to tap and nothing said', async () => {
  const request = makeRequest();
  await open(request);
  expect(mixOn()).toEqual(MIX_NAMES);
  expect(line('Taurus SC').textContent).toContain('¾ gal · 0.3 fl oz');
  expect(screen.queryByRole('button', { name: 'Usual mix' })).toBeNull();
  expect(screen.queryByText('Select at least one product.')).toBeNull();
  expect(request.reads()).toHaveLength(0);
});

test('words that name part of the mix take the rest off, and the usual brings it back', async () => {
  const box = await open(makeRequest({ products: [said('taurus', 'Taurus')] }));
  say(box, 'Sprayed Taurus outside.');
  await waitFor(() => expect(mixOn()).toEqual(['Taurus SC']));
  say(box, 'Did the usual outside.');
  await waitFor(() => expect(mixOn()).toEqual(MIX_NAMES));
});

test('a spot product said on its own goes on beside the mix', async () => {
  const box = await open(makeRequest({ products: [GEL_FIVE] }));
  say(box, '5 grams of the Advion gel by the door.');
  await waitFor(() => expect(line('Advion Ant Bait Gel')).toBeTruthy());
  expect(mixOn()).toEqual(MIX_NAMES);
});

test('"didn\'t do the usual" takes the mix off', async () => {
  const box = await open(makeRequest({ products: [GEL_FIVE] }));
  say(box, "Didn't do the usual, 5 grams of the Advion gel inside.");
  await waitFor(() => expect(line('Advion Ant Bait Gel')).toBeTruthy());
  expect(mixOn()).toEqual([]);
});

test('a mix the words brought back comes off again when they are corrected', async () => {
  let products = [said('taurus', 'Taurus')];
  const base = makeRequest();
  const box = await open(async (path, options) => (path.includes('/voice-fill/products') ? { enabled: true, available: true, status: 'read', products, unclear: [] } : base(path, options)));
  say(box, 'Sprayed Taurus.');
  await waitFor(() => expect(mixOn()).toEqual(['Taurus SC']));
  products = [];
  say(box, 'Did the usual.');
  await waitFor(() => expect(mixOn()).toEqual(MIX_NAMES));
  say(box, "Didn't do the usual.");
  await waitFor(() => expect(mixOn()).toEqual([]));
});

test('the words bring products sized for the home, with no tap to confirm each', async () => {
  const request = makeRequest({ products: [...SPRAYS, GEL_FIVE] });
  const box = await open(request);
  say(box, 'Sprayed the Taurus and Crosscheck by linear feet, 5 grams of the Advion gel for a spot treatment.');
  await waitFor(() => expect(line('Taurus SC')).toBeTruthy());
  expect(line('Taurus SC').textContent).toContain('¾ gal · 0.3 fl oz');
  expect(line('LESCO Crosscheck Plus')).toBeTruthy();
  expect(line('LESCO 90/10 Nonionic Surfactant')).toBeTruthy();
  expect(line('Advion Ant Bait Gel').textContent).toContain('5 g');
  expect(screen.queryByRole('region', { name: 'Confirm what I filled' })).toBeNull();
  expect(request.reads()).toHaveLength(1);
});

const INSIDE = [
  { id: 'antapex', name: 'Atticus Antapex WSG', category: 'Insecticide', default_rate: '10-30', default_unit: 'g/gal', inventory_unit: 'g' },
  { id: 'gentrol', name: 'Gentrol IGR', category: 'IGR', default_rate: '1', default_unit: 'fl_oz/gal', inventory_unit: 'fl_oz' },
];
const withInside = (products) => makeRequest({ products, context: { products: [...CATALOG, ...INSIDE] } });

test('Antapex and Gentrol stand on the sheet off, and one said goes on at what a home usually takes (owner 2026-12-29)', async () => {
  const box = await open(withInside([said('antapex', 'Antapex', { method: 'spot_treatment' })]));
  for (const { name } of INSIDE) expect(line(name).textContent).toContain('Not used');
  say(box, 'Did the usual and sprayed Antapex in the kitchen.');
  await waitFor(() => expect(line('Atticus Antapex WSG').textContent).toContain('0.1 gal · 1 g'));
  expect(line('Gentrol IGR').textContent).toContain('Not used');
  expect(mixOn()).toEqual(MIX_NAMES);
});

test('an amount said for an inside spray stands', async () => {
  const box = await open(withInside([said('antapex', '3 grams of Antapex', { amount: 3, unit: 'g', method: 'spot_treatment' })]));
  say(box, 'Did the usual and 3 grams of Antapex inside.');
  await waitFor(() => expect(line('Atticus Antapex WSG').textContent).toMatch(/(^|[^.\d])3 g/));
  expect(line('Atticus Antapex WSG').textContent).not.toContain('0.1 gal');
});

test('a tap puts on Gentrol alone', async () => {
  await open(withInside([]));
  fireEvent.click(screen.getByRole('button', { name: 'Gentrol IGR — not used' }));
  expect(line('Gentrol IGR').textContent).toContain('0.1 gal · 0.1 fl oz');
  expect(line('Atticus Antapex WSG').textContent).toContain('Not used');
});

test('a one-time visit, which is not on the one-tap report, opens talk-first too', async () => {
  const visit = { ...VISIT, serviceType: 'One-Time Pest Control Service', serviceKey: 'one_time_pest_control', isRecurring: false };
  const box = await open(makeRequest({ products: SPRAYS, visit, context: { oneTap: false } }), { service: { ...SERVICE, serviceType: visit.serviceType } });
  expect(mixOn()).toEqual(MIX_NAMES);
  say(box, 'Sprayed Taurus and Crosscheck.');
  await waitFor(() => expect(mixOn()).toEqual(MIX_NAMES));
  expect(screen.queryByRole('region', { name: 'Confirm what I filled' })).toBeNull();
});

test('the same words are read once, and new words again', async () => {
  const request = makeRequest({ products: SPRAYS });
  const box = await open(request);
  say(box, 'Sprayed Taurus and Crosscheck.');
  await waitFor(() => expect(line('Taurus SC')).toBeTruthy());
  fireEvent.blur(box);
  expect(request.reads()).toHaveLength(1);
  say(box, 'Sprayed Taurus and Crosscheck. Ants by the door.');
  await waitFor(() => expect(request.reads()).toHaveLength(2));
});

test('Taurus at its yearly limit is not on the mix it opens with, nor brought by "the usual", and the sheet says so', async () => {
  const limit = { taurusYearly: { count: 4, high: 4, low: 0, eligible: false, year: 2026 } };
  const request = makeRequest({ context: limit });
  const box = await open(request);
  expect(mixOn()).toEqual(MIX_NAMES.slice(1));
  expect(screen.getByText("Skip Taurus: yearly label limit reached (4 this year).")).toBeTruthy();
  say(box, 'Did the usual outside.');
  await waitFor(() => expect(request.reads()).toHaveLength(1));
  expect(mixOn()).toEqual(MIX_NAMES.slice(1));
});

test('a spot product with no amount holds the send until one is entered', async () => {
  const box = await open(makeRequest({ products: [said('gel', 'the Advion gel')] }));
  say(box, 'Used the Advion gel by the door.');
  await waitFor(() => expect(line('Advion Ant Bait Gel')).toBeTruthy());
  expect(screen.getByText(/Enter the amount for Advion Ant Bait Gel/)).toBeTruthy();
});

test('a product it could not tell is asked about, never guessed', async () => {
  const box = await open(makeRequest({ unclear: [{ heard: 'the pink stuff', reason: 'unknown_product' }] }));
  say(box, 'Sprayed the pink stuff.');
  expect(await screen.findByText(/the pink stuff.*: it is not a product on this list/)).toBeTruthy();
});

test('a described spray is answered by the mix on the list; a name it does not know is asked about', async () => {
  const box = await open(makeRequest({ unclear: [{ heard: 'a non-repellent solution', reason: 'unknown_product' }, { heard: 'this surfactant', reason: 'ambiguous_product' }, { heard: 'the pink stuff', reason: 'unknown_product' }] }));
  say(box, 'Sprayed a non-repellent solution with this surfactant, and the pink stuff.');
  expect(await screen.findByText('1 to look at')).toBeTruthy();
  expect(screen.getByText(/the pink stuff/, { selector: '.tech-visit-check-text' })).toBeTruthy();
});

test('a failed read leaves the list as it was', async () => {
  const request = makeRequest({ fail: true });
  const box = await open(request);
  say(box, 'Sprayed Taurus.');
  expect(await screen.findByText('Couldn’t read the note')).toBeTruthy();
  expect(mixOn()).toEqual(MIX_NAMES);
});

test('what was said is what is saved', async () => {
  const request = makeRequest({ products: [...SPRAYS, GEL_FIVE] });
  const box = await open(request);
  say(box, 'Sprayed the Taurus and Crosscheck, 5 grams of the Advion gel.');
  await waitFor(() => expect(line('Taurus SC')).toBeTruthy());
  const tap = async (name) => {
    await waitFor(() => expect(screen.getByRole('button', { name }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name }));
  };
  await tap('Generate AI report');
  await screen.findByText('Report the customer will see');
  await tap('Send and finish');
  await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true), { timeout: 4000 });
  const sent = request.calls.find((c) => c.path.endsWith('/complete')).body.products;
  expect(sent.map((p) => [p.productId, Number(p.totalAmount), p.amountUnit])).toEqual([
    ['taurus', 0.3, 'fl_oz'], ['cross', 1.25, 'fl_oz'], ['surf', 0.125, 'fl_oz'], ['gel', 5, 'g'],
  ]);
});

test.each([
  ['voice fill off', {}, { voiceFillEnabled: false }, VISIT],
  ['one-tap off on a recurring visit', { oneTap: false }, {}, VISIT],
  ['a re-service', {}, {}, { ...VISIT, serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', isCallback: true, isRecurring: false }],
])('%s: the sheet opens on the house mix as before', async (_label, context, props, visit) => {
  await open(makeRequest({ context, visit }), { ...props, service: { ...SERVICE, serviceType: visit.serviceType } });
  expect(await screen.findByRole('group', { name: 'Taurus SC' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Usual mix' })).toBeNull();
});

test('the customer line fills in from the note, a tap wins over it, and it is what is saved', async () => {
  const request = makeRequest({ products: SPRAYS });
  const box = await open(request);
  const customer = () => within(line('Customer home?')).getAllByRole('button')[0];
  expect(customer().textContent).toBe('Customer home?Not answered');
  say(box, 'Sprayed Taurus and Crosscheck. Nobody home, gate was locked.');
  await waitFor(() => expect(customer().textContent).toBe('Customer home?Not home, partial access'));
  fireEvent.click(customer());
  fireEvent.click(screen.getByRole('button', { name: /^Not home — full access/ }));
  expect(customer().textContent).toBe('Customer home?Not home, full access');
  say(box, 'Sprayed Taurus and Crosscheck. Customer was home, spoke with them.');
  expect(customer().textContent).toBe('Customer home?Not home, full access');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
  await screen.findByText('Report the customer will see');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send and finish' }).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));
  await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true));
  expect(request.calls.find((c) => c.path.endsWith('/complete')).body.customerInteraction).toBe('not_home_full_access');
});

test('nothing said about the customer holds nothing and saves no answer', async () => {
  const request = makeRequest({ products: SPRAYS });
  const box = await open(request);
  say(box, 'Sprayed Taurus and Crosscheck around the home.');
  await waitFor(() => expect(line('Taurus SC')).toBeTruthy());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
  await screen.findByText('Report the customer will see');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send and finish' }).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));
  await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true));
  expect(request.calls.find((c) => c.path.endsWith('/complete')).body.customerInteraction || '').toBe('');
});

test('the tip and blog post are one line each, and picking closes the line', async () => {
  const request = makeRequest();
  const base = request.getMockImplementation();
  request.mockImplementation(async (path, options) => {
    if (path.endsWith('/tech-tips')) return { available: true, groups: [{ tips: [{ id: 'bulbs', label: 'Warm porch bulbs', copy: 'Fewer bugs.' }] }], more: [] };
    if (path.split('?')[0].endsWith('/blog-posts')) return { available: true, posts: [{ id: 'b1', title: 'Ghost ants after rain', url: 'https://www.wavespestcontrol.com/blog/x/' }] };
    return base(path, options);
  });
  await open(request);
  const tip = () => within(line('Tip')).getAllByRole('button')[0];
  await waitFor(() => expect(line('Tip')).toBeTruthy());
  expect(line('Blog').textContent).toBe('Blog');
  expect(screen.queryByText('Fewer bugs.')).toBeNull();
  if (tip().textContent === 'Tip') {
    fireEvent.click(tip());
    fireEvent.click(await within(line('Tip')).findByRole('button', { name: /Warm porch bulbs/ }));
  }
  expect(tip().textContent).toBe('TipWarm porch bulbs');
  expect(tip().getAttribute('aria-expanded')).toBe('false');
});

test('a corrected note takes a product back off, and the same words again bring it back', async () => {
  const box = await open(makeRequest());
  say(box, 'Did the usual.');
  await waitFor(() => expect(line('Taurus SC')).toBeTruthy());
  say(box, 'Did the usual, but no Taurus today.');
  await waitFor(() => expect(line('Taurus SC')).toBeNull());
  expect(line('LESCO Crosscheck Plus')).toBeTruthy();
  say(box, 'Did the usual.');
  await waitFor(() => expect(line('Taurus SC')).toBeTruthy());
});

test('an answer a note gave is shown, and pressed, on the next sheet at the stop', () => {
  render(<CustomerHomeSection value="customer_not_home" onChange={() => {}} />);
  expect(screen.getByRole('button', { name: 'Not home' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getAllByRole('button')).toHaveLength(5);
});

test('taking the words back takes the answer back from the next sheet too', async () => {
  // As the schedule page does it: the stop's answer is handed back to an open sheet as it changes.
  const stop = { answer: 'tech_home_no_answer' };
  const Page = () => {
    const [answer, setAnswer] = React.useState(stop.answer);
    const service = { ...SERVICE, initialCustomerHome: answer, driveway: { onCustomerHomeChange: (value) => { stop.answer = value; setAnswer(value); } } };
    return <FastCompleteSheet service={service} request={request} onClose={() => {}} onCompleted={() => {}} voiceFillEnabled />;
  };
  const request = makeRequest();
  render(<Page />);
  const box = await screen.findByLabelText('Tell me about the visit');
  say(box, 'Nobody home.');
  await waitFor(() => expect(stop.answer).toBe('customer_not_home'));
  say(box, 'Nobody home last time.');
  await waitFor(() => expect(stop.answer).toBe('tech_home_no_answer'));
  expect(line('Customer home?').textContent).toContain("Home, didn't speak with them");
});

test('a note that could not be read is one red line: Retry reads it again, Skip leaves the products to the technician', async () => {
  const working = makeRequest({ products: SPRAYS });
  let down = true;
  const request = async (path, options) => {
    if (down && path.includes('/voice-fill/products')) throw new Error('offline');
    return working(path, options);
  };
  const box = await open(request);
  say(box, 'Sprayed Taurus and Crosscheck.');
  expect(await screen.findByText('Couldn’t read the note')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Check' })).toBeNull();
  down = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(line('Taurus SC')).toBeTruthy());
  expect(screen.queryByText('Couldn’t read the note')).toBeNull();
  down = true;
  say(box, 'Sprayed Taurus and Crosscheck. Ants by the door.');
  fireEvent.click(await screen.findByRole('button', { name: 'Skip' }));
  expect(screen.queryByText('Couldn’t read the note')).toBeNull();
});

test('an amount that was said stands alone: no gallons or rate the sheet worked out goes with it', async () => {
  const two = { ...said('taurus', '2 fluid ounces of Taurus'), amount: 2, unit: 'fl_oz' };
  for (const first of ['', 'Sprayed Taurus.']) {
    let products = [said('taurus', 'Taurus')];
    const base = makeRequest();
    const request = async (path, options) => (path.includes('/voice-fill/products') ? { enabled: true, available: true, status: 'read', products, unclear: [] } : base(path, options));
    const box = await open(request);
    if (first) {
      say(box, first);
      await waitFor(() => expect(line('Taurus SC')).toBeTruthy());
    }
    products = [two];
    say(box, 'Used 2 fluid ounces of Taurus outside.');
    await waitFor(() => expect(line('Taurus SC')?.textContent).toContain('2 fl oz'));
    expect(line('Taurus SC').textContent).not.toContain('¾ gal ·');
    const tap = async (name) => {
      await waitFor(() => expect(screen.getByRole('button', { name }).disabled).toBe(false));
      fireEvent.click(screen.getByRole('button', { name }));
    };
    await tap('Generate AI report');
    await screen.findByText('Report the customer will see');
    await tap('Send and finish');
    await waitFor(() => expect(base.calls.some((c) => c.path.endsWith('/complete'))).toBe(true), { timeout: 4000 });
    const [row] = base.calls.find((c) => c.path.endsWith('/complete')).body.products;
    expect([Number(row.totalAmount), row.amountUnit]).toEqual([2, 'fl_oz']);
    expect(row.rate ?? null).toBeNull();
    cleanup();
  }
});

test('Retry goes away once the note reader is turned off, and Skip still works', async () => {
  const base = makeRequest();
  let error = new Error('offline');
  const box = await open(async (path, options) => {
    if (path.includes('/voice-fill/products')) throw error;
    return base(path, options);
  });
  say(box, 'Sprayed Taurus.');
  await screen.findByText('Couldn’t read the note');
  error = Object.assign(new Error('gone'), { status: 404 });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
  expect(screen.queryByText('Couldn’t read the note')).toBeNull();
});
