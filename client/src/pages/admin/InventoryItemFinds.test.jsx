// @vitest-environment jsdom
// "Find pages and prices" on a new product or tool (owner 2026-12-23): shown with links, never saved.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ItemFinds from './InventoryItemFinds';

const fact = (kind, rest = {}) => ({ kind, value: `Synthetic ${kind}`, url: `https://m.example/${kind}`, namesItem: 'yes', priceUsd: null, ...rest });
const offer = (rest = {}) => ({ priceUsd: 95, pack: '78 oz', shippingUsd: 0, shippingEstimated: false, deliveredUsd: 95, deliveredPerOz: 1.218, availability: 'in_stock', ...rest });
const done = (rest = {}) => ({ id: 'f1', status: 'done', foundAt: '2026-12-24T13:00:00Z', web: { facts: [] }, stores: { stores: [], best: null }, ...rest });
let answers;
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => answers.shift() })));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const start = async (props, ...rest) => {
  answers = [{ id: 'f1', status: 'waiting' }, ...rest];
  const view = render(<ItemFinds {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Find pages and prices' }));
  await flush();
  return view;
};

it('waits for the office Mac, then shows each store in its own words', async () => {
  await start({ kind: 'product', name: ' Taurus  SC ', registration: '53883-279' }, { id: 'f1', status: 'working' }, done({
    web: { facts: [fact('photo_page'), fact('safety_sheet', { namesItem: 'opens' })] },
    stores: {
      best: 'Low', stores: [
        { store: 'Paid', status: 'found', url: 'https://paid.example/', offer: offer({ priceUsd: 30, pack: '20 oz', shippingUsd: 12, deliveredUsd: 42, deliveredPerOz: 2.1 }) },
        { store: 'Guess', status: 'found', url: 'https://guess.example/', offer: offer({ shippingUsd: null, shippingEstimated: true, deliveredUsd: null, deliveredPerOz: null, availability: 'out_of_stock' }) },
        { store: 'Low', status: 'found', url: 'https://low.example/', offer: offer({ pack: '78 Ounce' }) },
        { store: 'Maybe', status: 'unproven', url: 'https://maybe.example/', offer: null }, { store: 'Shut', status: 'blocked', url: null, offer: null },
      ],
    },
  }));
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ kind: 'product', name: 'Taurus SC', size: '', registration: '53883-279' });
  expect(screen.getByRole('status')).toHaveTextContent('office Mac is looking');
  await flush(5000);
  expect(screen.getByRole('button')).toBeDisabled();
  await flush(5000);
  expect(screen.getByText('$95.00 for 78 oz · free delivery · $1.22 per oz')).toHaveAttribute('href', 'https://low.example/');
  expect(screen.getAllByText('Lowest known price per ounce, delivered')).toHaveLength(1);
  expect(screen.getByText('$30.00 for 20 oz · $42.00 delivered · $2.10 per oz')).toBeInTheDocument();
  expect(screen.getByText('$95.00 for 78 oz · delivery cost not known · out of stock')).toBeInTheDocument();
  expect(screen.getByText('Same name, not confirmed')).toHaveAttribute('href', 'https://maybe.example/');
  expect(screen.getAllByRole('listitem').slice(2).map((row) => row.textContent)).toEqual([
    expect.stringMatching(/^Low\$95/), expect.stringMatching(/^Paid/), expect.stringMatching(/^Guess/), expect.stringMatching(/^Maybe/), 'Turned us awayShut',
  ]);
  expect(screen.getAllByText('m.example')).toHaveLength(2); // the site, not the helper's own words
  expect(screen.getByText(/A PDF. Open it to check/)).toBeInTheDocument();
  expect(screen.queryByText('Maker')).toBeNull(); // not found, and the maker's page says it
  expect(screen.getByText(/Nothing here is saved/)).toBeInTheDocument();
});

it('a tool shows a price only where its page states one, and a script link is not a link', async () => {
  await start({ kind: 'equipment', name: 'Echo PB-2520' }, done({ web: { facts: [
    fact('store_page', { value: 'One', priceUsd: 199.99, soldAs: 'Echo PB-2520 Blower' }), fact('store_page', { value: 'Two', url: 'https://two.example/' }), fact('maker', { value: 'Bad', url: 'javascript:alert(1)' }),
  ] } }));
  expect(screen.queryByLabelText(/^Pack size/)).toBeNull();
  await flush(5000);
  expect(screen.getByText('$199.99 · delivery not checked')).toBeInTheDocument();
  expect(screen.getByText('Echo PB-2520 Blower')).toBeInTheDocument();
  expect(screen.getByText('Open to see the price')).toHaveAttribute('href', 'https://two.example/');
  expect(screen.getByText('Bad')).not.toHaveAttribute('href');
});

it('a half that failed says so, and a lookup nobody answered says why', async () => {
  await start({ kind: 'product', name: 'Taurus SC' }, done({ stores: null }));
  await flush(5000);
  expect(screen.getAllByText('Not found')).toHaveLength(2); // the maker's page and the safety sheet
  expect(screen.getByText('The store search did not finish.')).toBeInTheDocument();
  answers = [{ id: 'f2', status: 'waiting' }, { id: 'f2', status: 'failed', error: 'The office Mac did not pick this up.' }];
  fireEvent.click(screen.getByRole('button', { name: 'Find pages and prices' }));
  await flush(5000);
  expect(screen.getByText('The office Mac did not pick this up.')).toBeInTheDocument();
  expect(screen.getByRole('button')).toBeEnabled();
});

it('another size or EPA number drops the answer on its way, and can be asked at once', async () => {
  const { rerender } = await start({ kind: 'product', name: 'Taurus SC' }, done());
  fireEvent.change(screen.getByLabelText(/^Pack size/), { target: { value: '20 oz' } });
  expect(screen.getByRole('button')).toBeEnabled();
  await flush(5000);
  expect(screen.queryByText(/Nothing here is saved/)).toBeNull();
  answers = [{ id: 'f2', status: 'waiting' }, done()];
  fireEvent.click(screen.getByRole('button'));
  await flush();
  expect(JSON.parse(fetch.mock.calls.at(-1)[1].body)).toMatchObject({ size: '20 oz' });
  rerender(<ItemFinds kind="product" name="Taurus SC" registration="53883-279" />);
  await flush(5000);
  expect(screen.queryByText(/Nothing here is saved/)).toBeNull();
  expect(screen.getByRole('button')).toBeEnabled();
});

it('another name drops the answer on its way, and a closed form stops asking', async () => {
  const { rerender, unmount } = await start({ kind: 'product', name: 'Taurus SC' }, done({ web: { facts: [fact('maker')] } }));
  rerender(<ItemFinds kind="product" name="Demand CS" />);
  await flush(5000);
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.getByRole('button')).toBeEnabled();
  const calls = fetch.mock.calls.length;
  answers = [{ id: 'f3', status: 'waiting' }];
  fireEvent.click(screen.getByRole('button'));
  await flush();
  unmount();
  await flush(20000);
  expect(fetch.mock.calls).toHaveLength(calls + 1);
});
