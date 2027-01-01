// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { formatStockText } from './inventoryCompactHelpers';
import { moaText } from '../../lib/moa-text';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data) => ({ ok: true, json: async () => data });
const STATS = {
  products: { total: 12, priced: 9, needsPrice: 3, inStock: 5, lowStock: 2 },
  vendors: { total: 4 },
  approvals: { pending: 2 },
  restockRequests: { open: 1 },
};
const PRODUCTS = [
  {
    id: 'p-1',
    name: 'Synthetic barrier concentrate',
    category: 'General pest',
    containerSize: '1 gal',
    activeIngredient: 'Synthetic active',
    moaGroup: '3A',
    inventoryOnHand: null,
    inventoryUnit: 'oz',
    lowStock: false,
    bestPrice: 42.5,
    costPerUnit: 0.332,
    costUnit: 'oz',
    bestVendor: 'Fixture Supply',
    needsPricing: true,
    vendorPricing: [],
  },
  {
    id: 'p-2',
    name: 'Zero stock bait',
    category: 'Rodent',
    containerSize: '4 lb',
    labelSourceNote: 'Synthetic label research',
    activeIngredient: 'Synthetic bait',
    moaGroup: '',
    inventoryOnHand: 0,
    inventoryUnit: 'lb',
    lowStock: true,
    bestPrice: 18,
    costPerUnit: 4.5,
    costUnit: 'lb',
    bestVendor: 'Fixture Supply',
    needsPricing: false,
    vendorPricing: [],
  },
];

function Host({ role = 'admin' }) {
  return (
    <IntelligenceBarPageDataProvider>
      <Outlet context={{ user: { role } }} />
    </IntelligenceBarPageDataProvider>
  );
}

function mount(query = 'tab=products', role = 'admin') {
  return render(
    <MemoryRouter initialEntries={[`/admin/inventory?${query}`]}>
      <Routes>
        <Route element={<Host role={role} />}>
          <Route path="/admin/inventory" element={<InventoryPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
    const path = String(url);
    if (opts.method === 'DELETE') return Promise.resolve(reply({ ok: true }));
    if (path.includes('/inventory/stats')) return Promise.resolve(reply(STATS));
    if (path.includes('/inventory/vendors')) return Promise.resolve(reply({ vendors: [{ id: 'v1', name: 'Fixture Supply', active: true }] }));
    if (path.includes('/inventory/approvals')) return Promise.resolve(reply({ approvals: [], total: 0 }));
    if (path.includes('/restock-requests')) return Promise.resolve(reply({ requests: [] }));
    if (path.includes('/movements')) return Promise.resolve(reply({ movements: [] }));
    if (path.includes('/inventory?')) {
      return Promise.resolve(reply({
        products: PRODUCTS,
        total: 1,
      }));
    }
    return Promise.resolve(reply({}));
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Inventory compact layout and products controls', () => {
  it.each([
    ['gal', '1 gal', '0 gal'],
    [null, '2.5 gal', '0 gal'],
    [null, '25 lb', '0 lb'],
    [null, '16 oz', '0 oz'],
    [null, '96 fl oz', '0 fl oz'],
    [null, '400 mL (13.52 fl oz)', '0 ml'],
    [null, '4 x 30g tubes', '0 g'],
    [null, '100 count', '0 each'],
    [null, null, '0'],
  ])('reads uncounted stock with unit %s and size %s as %s', (inventoryUnit, containerSize, text) => {
    expect(formatStockText({ inventoryOnHand: null, inventoryUnit, containerSize })).toBe(text);
  });

  it('never gives a counted amount its package unit', () => {
    expect(formatStockText({ inventoryOnHand: 5, inventoryUnit: null, containerSize: '1 gal' })).toBe('5');
  });

  it.each([
    ['Group 28 + 4A', '28 + 4A'],
    ['Group 3 + Group 29', '3 + 29'],
    ['IRAC 15', 'IRAC 15'],
    ['3A', '3A'],
    [null, ''],
  ])('reads the MOA %s as %s', (saved, text) => {
    expect(moaText(saved)).toBe(text);
  });

  it.each(['admin', 'technician'])('lists only what is in stock from the In Stock tab between All and Low Stock (%s)', async (role) => {
    mount('tab=products', role);
    const inStock = await screen.findByRole('button', { name: 'In Stock 5' });
    expect(inStock.previousElementSibling).toHaveAccessibleName('All 12');
    expect(inStock.nextElementSibling).toHaveAccessibleName('Low Stock 2');
    fireEvent.click(inStock);
    expect(inStock).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(fetch.mock.calls.some(([u]) => String(u).includes('&stock=in'))).toBe(true));
  });

  it('shows the note on a supply as its specs', async () => {
    const supply = { ...PRODUCTS[1], name: 'Synthetic shirt', category: 'supplies', labelSourceNote: 'Synthetic fabric' };
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => (String(url).includes('/inventory?') ? Promise.resolve(reply({ products: [supply], total: 1 })) : answer(url, opts)));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic shirt' }));
    expect(screen.getByText('Synthetic fabric').parentElement).toHaveTextContent('Specs: Synthetic fabric');
  });

  it.each([
    ['admin', ['Product', 'Active Ingredient', 'MOA', 'Stock', 'Unit Cost', 'Vendor', '']],
    ['technician', ['Product', 'Active Ingredient', 'MOA', 'Stock']],
  ])('names a row by its product alone, and opens it across every column with its category and size (%s)', async (role, heads) => {
    mount('tab=products', role);
    const name = await screen.findByRole('button', { name: 'Zero stock bait' });
    expect(name).toHaveTextContent(/^Zero stock bait$/);
    expect(screen.queryByText(/Rodent|4 lb/)).not.toBeInTheDocument();
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual(heads);
    fireEvent.click(name);
    expect(screen.queryByText('Synthetic label research')).not.toBeInTheDocument();
    const details = name.closest('tr').nextElementSibling;
    expect(details.firstElementChild.colSpan).toBe(heads.length);
    expect(details).toHaveTextContent('Category: Rodent');
    expect(details).toHaveTextContent('Size: 4 lb');
  });

  it('says a price is needed instead of $0.00, writes unit costs in plain words, and leaves unknown facts blank', async () => {
    const own = { ...PRODUCTS[1], activeIngredient: '', bestVendor: null };
    PRODUCTS.push(
      { ...own, id: 'p-none', name: 'No price', bestPrice: null, costPerUnit: null, costUnit: null },
      { ...own, id: 'p-list', name: 'Priced list', unitPrices: [{ unit: 'fl-oz', pricePerUnit: 6.44 }, { unit: 'ml', pricePerUnit: 0.0042 }] },
      { ...own, id: 'p-cost-only', name: 'Cost only', bestPrice: null, costPerUnit: 2.5, costUnit: 'lb' },
      { ...own, id: 'p-pack', name: 'Pack only', bestPrice: 18, costPerUnit: null, costUnit: null },
      { ...own, id: 'p-cost', name: 'Priced cost', costPerUnit: 1.03, costUnit: 'fl_oz' },
    );
    try {
      mount('tab=products', 'admin');
      await screen.findByText('No price');
      const cells = (name) => [...screen.getByRole('button', { name }).closest('tr').cells].slice(1, -1).map((cell) => cell.textContent);
      expect(cells('No price')).toEqual(['', '', '0 lbLow stock', 'Needs price', '']);
      expect(cells('Priced list')).toEqual(['', '', '0 lbLow stock', '$6.44/fl oz · $0.0042/ml', '']);
      expect(cells('Priced cost')[3]).toBe('$1.03/fl oz');
      expect(cells('Cost only')[3]).toBe('$2.50/lbNeeds price');
      expect(cells('Pack only')[3]).toBe('$18.00');
    } finally {
      PRODUCTS.splice(-5);
    }
  });

  it('leads each vendor price with its cost per unit, cheapest per unit first, and keeps the pack price beside it', async () => {
    const at = (vendorName, price, quantity, perOz) => ({ vendorName, price, quantity, unitPrices: perOz && [{ unit: 'fl-oz', pricePerUnit: perOz }] });
    PRODUCTS.push({ ...PRODUCTS[1], id: 'p-vendors', name: 'Three vendors', vendorPricing: [at('No size', 5, null, null), at('Small pack', 90, '16 fl oz', 5.625), at('Big pack', 507.96, '1 gal', 3.968438)] });
    try {
      mount('tab=products', 'admin');
      fireEvent.click(await screen.findByRole('button', { name: 'Three vendors' }));
      const rows = [...screen.getByText('Vendor prices').parentElement.querySelectorAll('.inv-line')].map((row) => row.textContent);
      expect(rows).toEqual([
        expect.stringMatching(/Big pack.*\$3\.97\/fl oz.*\$507\.96 for 1 gal/),
        expect.stringMatching(/Small pack.*\$5\.63\/fl oz.*\$90\.00 for 16 fl oz/),
        expect.stringMatching(/No size.*\$5\.00/),
      ]);
    } finally {
      PRODUCTS.splice(-1);
    }
  });

  it('sorts counted packs by cost each, with a case it cannot compare last', async () => {
    const at = (vendorName, price, quantity, unit, each) => ({ vendorName, price, quantity, unitPrices: [{ unit, pricePerUnit: each }] });
    PRODUCTS.push({ ...PRODUCTS[1], id: 'p-count', name: 'Counted traps', vendorPricing: [at('One case', 1, '1 case', 'case', 1), at('Two pack', 10, '2 count', 'each', 5), { ...at('Ten pack', 20, '10 count', 'each', 2), isBest: true }] });
    try {
      mount('tab=products', 'admin');
      fireEvent.click(await screen.findByRole('button', { name: 'Counted traps' }));
      const rows = [...screen.getByText('Vendor prices').parentElement.querySelectorAll('.inv-line')].map((row) => row.textContent);
      expect(rows).toEqual([expect.stringContaining('$2.00/each'), expect.stringContaining('$5.00/each'), expect.stringContaining('$1.00/case')]);
    } finally {
      PRODUCTS.splice(-1);
    }
  });

  it('keeps both queue shortcuts beside Low Stock at zero', async () => {
    const original = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => String(url).includes('/inventory/stats')
      ? Promise.resolve(reply({ ...STATS, approvals: { pending: 0 }, restockRequests: { open: 0 } }))
      : original(url, opts));
    mount('tab=products', 'admin');
    const low = await screen.findByRole('button', { name: /Low Stock 2/ });
    // Missing Documents (owner 2026-12-27, shown the screen) and Generics (owner 2027-01-01) sit between them.
    const queues = low.nextElementSibling.nextElementSibling.nextElementSibling;
    expect(queues).toHaveAccessibleName('0 Pending Approvals');
    expect(queues.nextElementSibling).toHaveAccessibleName('0 Order');
  });

  it('puts Pending Approvals, Restock and pricing beside All and Low Stock in one Products row, and repeats no count on another tab', async () => {
    mount('tab=products', 'admin');
    await screen.findByText('Synthetic barrier concentrate');

    // Counts appear once in the single Products row (no separate stats bar on Products).
    const allBtn = screen.getByRole('button', { name: /All 12/ });
    const row = allBtn.closest('.inv-tabs-row');
    expect(row).not.toBeNull();
    expect(screen.getAllByRole('button', { name: /All 12/ })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /Low Stock 2/ })).toHaveLength(1);
    expect(row).toContainElement(screen.getByRole('button', { name: /2 Pending Approvals/ }));
    expect(row).toContainElement(screen.getByRole('button', { name: /1 Order/ }));
    expect(row).toContainElement(screen.getByRole('button', { name: /Priced 9/ }));
    expect(row).toContainElement(screen.getByRole('button', { name: /Needs Price 3/ }));
    expect(screen.queryByRole('button', { name: 'More counts' })).not.toBeInTheDocument();

    // A queue shortcut opens its tab. The tab names carry the two queue counts there.
    fireEvent.click(screen.getByRole('button', { name: /1 Order/ }));
    const restock = await screen.findByRole('button', { name: 'Buy (1)' });
    expect(restock).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: 'Counts' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^2 Pending Approvals/ })).not.toBeInTheDocument();
  });

  it('provides one visible sticky search with clear, the pricing filters without a Filters button or a category list, and Reset', async () => {
    mount('tab=products', 'admin');
    await screen.findByText('Synthetic barrier concentrate');

    expect(screen.queryByRole('button', { name: /Filters/i })).not.toBeInTheDocument();
    const searches = screen.getAllByRole('searchbox', { name: 'Search' });
    expect(searches).toHaveLength(1);
    const search = searches[0];
    expect(search).toHaveAttribute('placeholder', 'Search');
    const start = search.closest('.inv-search-sticky').previousElementSibling;
    start.scrollIntoView = vi.fn();
    fireEvent.change(search, { target: { value: 'barrier' } });
    expect(start.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'instant' });
    await waitFor(() =>
      expect(fetch.mock.calls.some(([u]) => String(u).includes('search=barrier'))).toBe(true),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(search).toHaveValue('');

    start.scrollIntoView.mockClear();
    expect(screen.queryByLabelText('Product category')).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'General pest' } });
    expect(start.scrollIntoView).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: /Needs Price 3/ }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([u]) => String(u).includes('needsPricing=true') && /search=General(%20|\+)pest/.test(String(u)))).toBe(true),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(search).toHaveValue('');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument());
  });

  it('lists the short name, keeps the full name and group in the details, and saves an edited short name', async () => {
    const full = 'Synthetic 24-0-10 75% Coated Turfgrass Granular Fertilizer 50 lb. Bag';
    PRODUCTS.push({ ...PRODUCTS[0], id: 'p-3', name: full, displayName: 'Synthetic 24-0-10', category: 'soil_surfactant', categoryGroup: 'Soil & spray additives' });
    try {
      mount('tab=products', 'admin');
      const toggle = await screen.findByRole('button', { name: 'Synthetic 24-0-10' });
      const row = toggle.closest('tr');
      fireEvent.click(toggle);
      expect(await screen.findByText(full)).toBeInTheDocument();
      expect(row.nextElementSibling).toHaveTextContent('Category: Soil & spray additives');
      expect(row.nextElementSibling).not.toHaveTextContent('soil_surfactant');
      fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
      expect(screen.getByLabelText('Category')).toHaveValue('soil_surfactant');
      fireEvent.change(screen.getByLabelText('Short name'), { target: { value: 'Synthetic 24' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(fetch.mock.calls.find(([, opts]) => opts?.method === 'PUT')?.[1].body).toBe('{"displayName":"Synthetic 24"}'));
    } finally {
      PRODUCTS.pop();
    }
  });

  it('edits category and size in a form that replaces the row, and Cancel brings the row back', async () => {
    mount('tab=products', 'admin');
    const toggle = await screen.findByRole('button', { name: 'Synthetic barrier concentrate' });
    const row = toggle.closest('tr');
    fireEvent.click(toggle);
    fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('heading', { name: 'Synthetic barrier concentrate' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Synthetic barrier concentrate' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Category')).toBeVisible();
    expect(screen.getByLabelText('Size')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Synthetic barrier concentrate' })).toBeInTheDocument();
  });

  it('shows uncounted stock as 0 with its unit, expands and closes row details in place, and preserves delete confirmation', async () => {
    mount('tab=products', 'admin');
    const toggle = await screen.findByRole('button', { name: 'Synthetic barrier concentrate' });
    const row = toggle.closest('tr');
    const stockCell = row.querySelector('.inv-cell-stock');
    expect(stockCell).toHaveTextContent(/^0 oz$/);

    // Counted zero stock shows plain "Low stock" text.
    const zeroRow = screen.getByRole('button', { name: 'Zero stock bait' }).closest('tr');
    const zeroStock = zeroRow.querySelector('.inv-cell-stock');
    expect(zeroStock).toHaveTextContent('0 lb');
    expect(zeroStock).toHaveTextContent('Low stock');

    // Open row details via keyboard-operable toggle button, verify ExpandedProduct, then Close.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('Manual Adjustment')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Manual Adjustment')).not.toBeInTheDocument();

    // Delete confirmation works through the single row DOM.
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('dialog', { name: 'Delete Synthetic barrier concentrate?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete product' }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([u, o]) => String(u).includes('/admin/inventory/p-1') && o?.method === 'DELETE')).toBe(true),
    );
  });

  it('uses the shared page header, shows + Product on Products only, and respects technician role', async () => {
    const origWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    try {
      mount('tab=products', 'admin');
      await screen.findByText('Synthetic barrier concentrate');
      const nav = screen.getByRole('navigation', { name: 'Inventory section' });
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
      const productsBtn = screen.getByRole('button', { name: 'Products' });
      const vendorsBtn = within(nav).getByRole('button', { name: /^Vendors/ });
      expect(productsBtn).toHaveAttribute('aria-current', 'page');
      const addProductBtn = screen.getByRole('button', { name: 'Product' });
      expect(addProductBtn).toBeInTheDocument();
      expect(addProductBtn.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      // Selecting Vendors moves aria-current and hides Add Product on non-Products tabs.
      fireEvent.click(vendorsBtn);
      await waitFor(() => expect(vendorsBtn).toHaveAttribute('aria-current', 'page'));
      expect(screen.queryByRole('button', { name: 'Product' })).not.toBeInTheDocument();

      // Technician sees only permitted sections, no Add Product, and no owner-only counts.
      cleanup();
      mount('tab=products', 'technician');
      await screen.findByText('Synthetic barrier concentrate');
      expect(screen.queryByRole('button', { name: 'Product' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Vendors/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /4 Vendors/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Forecast' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /1 Order/ })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth });
    }
  });

  it('labels Protocols as Usage on desktop and phone and shows actual heading for hidden bookmarks without highlighting Products', async () => {
    mount('tab=products', 'admin');
    await screen.findByText('Synthetic barrier concentrate');
    expect(screen.getByRole('button', { name: 'Usage' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Protocols' })).not.toBeInTheDocument();

    cleanup();
    const origWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    try {
      mount('tab=products', 'admin');
      await screen.findByText('Synthetic barrier concentrate');
      expect(screen.getByRole('button', { name: 'Usage' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Protocols' })).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth });
    }

    cleanup();
    mount('tab=lawnFacts', 'admin');
    expect(await screen.findByRole('heading', { name: /Lawn/, level: 2 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Products' })).not.toHaveAttribute('aria-current', 'page');

    // A retired tab's saved link opens the tab that holds the same facts.
    for (const [retired, opens] of [['margins', 'Usage'], ['scrape', 'Vendors']]) {
      cleanup();
      mount(`tab=${retired}`, 'admin');
      expect(await screen.findByRole('button', { name: opens })).toHaveAttribute('aria-current', 'page');
    }
  });
});
