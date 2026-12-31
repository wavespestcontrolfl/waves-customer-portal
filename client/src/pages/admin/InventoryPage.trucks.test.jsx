// @vitest-environment jsdom
// Stock per truck (owner 2026-12-30): what the office sees and sends once a second truck is in use.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ProductsTab } from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const truck = (technicianId, name, raw, over) => ({ technicianId, name, raw, amount: raw == null ? null : Math.max(0, raw), countIt: raw == null || raw < 0, ...over });
const SINCE = '2027-03-01T12:00:00.000Z';
const split = (over) => ({ trucks: [truck('sam', 'Sam', 130), truck('alex', 'Alex', 18)], since: SINCE, unnamed: 0, difference: 0, ...over });

let product; let movements;
beforeEach(() => {
  movements = [];
  product = { id: 'product-1', name: 'Synthetic product', inventoryOnHand: 148, inventoryUnit: 'fl_oz', vendorPricing: [], truckStock: split() };
  localStorage.setItem('waves_admin_token', 'synthetic-token');
  vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
    const path = String(url);
    if (opts?.method) return response({ success: true });
    if (path.endsWith('/movements')) return response({ movements });
    if (path.includes('/inventory?')) return response({ products: [product], total: 1 });
    if (path.endsWith('/vendors')) return response({ vendors: [] });
    if (path.endsWith('/label-pipeline')) return response({ enabled: false });
    throw new Error(`Unexpected request: ${path}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const sent = (suffix) => fetch.mock.calls.filter(([url, opts]) => String(url).endsWith(suffix) && opts?.method).map(([, opts]) => JSON.parse(opts.body));
const choose = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const row = () => within(screen.getByRole('button', { name: 'Synthetic product' }));

async function openProduct() {
  const showToast = vi.fn();
  render(<MemoryRouter><IntelligenceBarPageDataProvider>
    <ProductsTab initialProductId="product-1" canAuthor showToast={showToast} />
  </IntelligenceBarPageDataProvider></MemoryRouter>);
  await screen.findByRole('button', { name: 'Apply Adjustment' });
  return showToast;
}

describe('the product list', () => {
  it('shows each truck under the name', async () => {
    await openProduct();
    expect(row().getByText('Sam 130 fl oz')).toBeInTheDocument();
    expect(row().getByText('Alex 18 fl oz')).toBeInTheDocument();
  });

  it.each([
    ['restock nobody was named for', { waiting: 1, unnamed: 78 }, 'Which truck got 78 fl oz?'],
    ['a restock whose unit does not convert', { waiting: 1 }, 'Which truck got the delivery?'],
    ['stock on no truck', { difference: 8 }, '8 fl oz on no truck'],
    ['trucks that hold more than the total', { difference: -8 }, 'Trucks hold 8 fl oz more than the total'],
    ['a truck that used more than it held', { trucks: [truck('sam', 'Sam', 130), truck('alex', 'Alex', -5)] }, 'Alex: count it'],
  ])('says in red: %s', async (_, over, text) => {
    product.truckStock = split(over);
    await openProduct();
    expect(row().getByText(text)).toHaveClass('text-alert-fg');
  });

  it('with one truck, shows no truck, offers no move and asks for none', async () => {
    delete product.truckStock;
    await openProduct();
    expect(screen.queryByText(/Sam/)).toBeNull();
    expect(screen.queryByLabelText('Truck')).toBeNull();
    expect(screen.queryByRole('option', { name: 'Move to another truck' })).toBeNull();
  });
});

describe('a new product', () => {
  it.each([[true, 0], [false, 1]])('on two trucks (%s) after a search that found nothing: On hand fields %i', async (onTrucks, fields) => {
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => (String(url).includes('/inventory?') ? response({ products: [], total: 0 }) : answer(url, opts)));
    render(<MemoryRouter><IntelligenceBarPageDataProvider><ProductsTab stats={{ onTrucks }} canAuthor showAddForm setShowAddForm={() => {}} showToast={() => {}} /></IntelligenceBarPageDataProvider></MemoryRouter>);
    await waitFor(() => expect(screen.queryAllByLabelText(/^On hand/)).toHaveLength(fields));
    await waitFor(() => expect(screen.getByLabelText(onTrucks ? /^Total low at/ : /^Low at/)).toBeInTheDocument());
    expect(screen.queryAllByLabelText(/^On hand/)).toHaveLength(fields);
  });
});

describe('the stock form', () => {
  it('moves from one truck to the other', async () => {
    const showToast = await openProduct();
    choose('Type', 'move');
    choose('From', 'sam');
    expect(screen.getByLabelText('To')).toHaveValue('alex');
    choose('Amount (fl oz)', '50');
    expect(screen.getByText(/Sam 130 →/).parentElement).toHaveTextContent('Sam 130 → 80 · Alex 18 → 68');
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Moved'));
    expect(sent('/tech-transfer')).toEqual([{ fromTechnicianId: 'sam', toTechnicianId: 'alex', quantity: 50, unit: 'fl_oz', idempotencyKey: expect.any(String) }]);
    expect(sent('/adjust')).toEqual([]);
  });

  it('warns about moving more than the truck shows', async () => {
    await openProduct();
    choose('Type', 'move');
    choose('From', 'alex');
    choose('Amount (fl oz)', '30');
    expect(screen.getByText(/more than Alex’s truck shows/)).toBeInTheDocument();
  });

  it('counts one truck, and the total follows', async () => {
    const showToast = await openProduct();
    choose('Type', 'count');
    choose('Truck', 'sam');
    choose('Counted on the truck (fl oz)', '100');
    expect(screen.getByText(/Sam 130 →/).parentElement).toHaveTextContent('Sam 130 → 100 · Total 148 → 118');
    fireEvent.click(screen.getByRole('button', { name: 'Save count' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Count saved'));
    expect(sent('/adjust')[0]).toMatchObject({ technicianId: 'sam', movementType: 'correction', setTotal: 100 });
  });

  it.each([['148', false, 'Total 148 → 148'], ['0', false, 'Total 148 → 148'], ['160', false, 'Total 148 → 160'], ['100', true, 'Total 148 → 100']])('counts %s on a truck whose last driver left stock on it (the other one counted since: %s)', async (typed, settled, text) => {
    product.truckStock = split({ trucks: [truck('sam', 'Sam', 0), truck('alex', 'Alex', 0, { settled })], difference: 148, loose: 148 });
    await openProduct();
    choose('Type', 'count');
    choose('Truck', 'sam');
    choose('Counted on the truck (fl oz)', typed);
    expect(screen.getByText(/Sam 0 →/).parentElement).toHaveTextContent(text);
  });

  it('leaves the total when the other truck used more than both hold', async () => {
    product.inventoryOnHand = -5;
    product.truckStock = split({ trucks: [truck('sam', 'Sam', 5), truck('alex', 'Alex', -10)] });
    await openProduct();
    choose('Type', 'count');
    choose('Truck', 'sam');
    choose('Counted on the truck (fl oz)', '5');
    expect(screen.getByText(/Sam 5 →/).parentElement).toHaveTextContent('Total -5 → -5');
  });

  it('sends nothing until a truck is picked', async () => {
    const showToast = await openProduct();
    choose('Amount (fl oz)', '5');
    fireEvent.click(screen.getByRole('button', { name: 'Apply Adjustment' }));
    expect(showToast).toHaveBeenCalledWith('Pick a truck');
    expect(sent('/adjust')).toEqual([]);
  });

  it('saves a low limit for one truck, and a cleared one goes back to what the visits suggest', async () => {
    product.truckStock = split({ trucks: [truck('sam', 'Sam', 130, { typedLowAt: 40, suggestedLowAt: 60, lowAt: 40 }), truck('alex', 'Alex', 18, { typedLowAt: null, suggestedLowAt: 48, lowAt: 48, low: true })] });
    await openProduct();
    expect(row().getByText('Alex low: 18 fl oz')).toHaveClass('text-alert-fg');
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
    expect(screen.getByLabelText('Alex low at (fl oz)')).toHaveAttribute('placeholder', 'Auto: 48');
    choose('Alex low at (fl oz)', '20');
    choose('Sam low at (fl oz)', '');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent('/inventory/product-1')).toEqual([{ truckLimits: [{ technicianId: 'sam', lowAt: null }, { technicianId: 'alex', lowAt: 20 }], expectedInventoryUnit: 'fl_oz' }]));
  });

  it('leaves the company total out of Edit', async () => {
    await openProduct();
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
    expect(screen.getByLabelText('Total low at (fl oz)')).toBeInTheDocument();
    expect(screen.queryByLabelText(/^On hand/)).toBeNull();
  });
});

it('keeps a count the server would not take yet, and says what to do first', async () => {
  const showToast = await openProduct();
  const answer = fetch.getMockImplementation();
  const why = 'Stock came in with no truck named. Pick its truck under Movement History first, then count.';
  fetch.mockImplementation(async (url, opts) => (opts?.method === 'POST' ? response({ error: why, code: 'restock_needs_truck' }, 409) : answer(url, opts)));
  choose('Type', 'count');
  choose('Truck', 'sam');
  choose('Counted on the truck (fl oz)', '120');
  fireEvent.click(screen.getByRole('button', { name: 'Save count' }));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(`Failed: ${why}`));
  expect(screen.getByLabelText('Counted on the truck (fl oz)')).toHaveValue(120);
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/movements')).length).toBeGreaterThan(1)); // the delivery to name shows
});

describe('Movement History', () => {
  const restock = (over) => ({ id: 'm1', movementType: 'restock', quantity: 78, unit: 'fl_oz', stockBefore: 70, stockAfter: 148, createdAt: '2027-03-02T12:00:00.000Z', ...over });

  it('asks which truck a restock went to, and saves the answer', async () => {
    movements = [restock({ needsTruck: true }), restock({ id: 'm0', createdAt: '2027-02-01T12:00:00.000Z' })];
    const showToast = await openProduct();
    const [picker, ...rest] = (await screen.findAllByRole('option', { name: 'Which truck?' })).map((option) => option.closest('select'));
    expect(rest).toEqual([]); // the one from before the second truck is not asked about
    fireEvent.change(picker, { target: { value: 'alex' } });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Truck saved'));
    expect(sent('/movements/m1/technician')).toEqual([{ technicianId: 'alex' }]);
  });

  it('asks again when the technician named has no truck', async () => {
    movements = [restock({ needsTruck: true, technicianId: 'kim', technicianName: 'Kim Sample' })];
    await openProduct();
    expect((await screen.findByRole('option', { name: 'Which truck?' })).closest('select')).toHaveValue('');
  });

  it('names both ends of a move', async () => {
    movements = [{ id: 'm2', movementType: 'tech_transfer', quantity: 50, unit: 'fl_oz', stockBefore: 148, stockAfter: 148, technicianName: 'Alex Sample', metadata: { fromTechnicianId: 'sam' }, createdAt: '2027-03-02T12:00:00.000Z' }];
    await openProduct();
    expect(await screen.findByText(/Sam → Alex/)).toBeInTheDocument();
    expect(screen.getByText('Move')).toBeInTheDocument();
  });
});
