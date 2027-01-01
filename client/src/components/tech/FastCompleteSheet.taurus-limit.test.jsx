// @vitest-environment jsdom
// Taurus SC's yearly label limit on the pest Fast Complete sheet:
// pest-recap/context carries the server's answer (whether another 0.06%
// application fits); when none fits the house mix opens without Taurus, a manual Taurus warns (never blocks), an unknown count
// leaves Taurus out too and says so.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { pickProduct, typeGallons } from './productLinesTestKit';
import FastCompleteSheet from './FastCompleteSheet';
import { ProductWarningsProvider } from '../ProductWarnings';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const UNKNOWN_LINE = 'Skip Navigator and Taurus: yearly count unavailable.';

const FULL = { high: 2, low: 0, count: 2, eligible: false, eligibleHigh: false, year: 2026 };
const ROOM = { high: 1, low: 0, count: 1, eligible: true, eligibleHigh: true, year: 2026 };

const CATALOG = [
  { id: 'taurus', name: 'Taurus SC', category: 'insecticide', active_ingredient: 'fipronil', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', inventory_unit: 'fl_oz', inventory_on_hand: '120.0000' },
  { id: 'crosscheck', name: 'LESCO Crosscheck Plus', category: 'insecticide', active_ingredient: 'bifenthrin', inventory_unit: 'fl_oz', inventory_on_hand: 96 },
  { id: 'lesco', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
];
const CONTEXT_SERVICE = {
  id: 'svc-1', customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1',
  serviceType: 'Pest Control Re-Service', scheduledDate: '2026-09-26', address: { line1: '123 Main St' },
  serviceKey: 'pest_re_service', status: 'confirmed',
};
const SERVICE = { id: 'svc-1', customerName: 'Pat Jones', serviceType: 'Pest Re-Service', address: '123 Main St', timeLabel: '2:00 PM' };

function makeRequest(taurusYearly, products = CATALOG) {
  return vi.fn(async (path) => {
    if (path.split('?')[0].endsWith('/pest-recap/context')) {
      return {
        ok: true, eligible: true, service: CONTEXT_SERVICE, products, commonProducts: [], existingRecord: null,
        ...(taurusYearly === undefined ? {} : { taurusYearly }),
      };
    }
    if (path.endsWith('/tech-rating-allowed')) return { allowed: false };
    if (path.endsWith('/tech-tips')) return { available: false };
    if (path.endsWith('/photos')) return { photos: [] };
    return {};
  });
}

async function open(taurusYearly, products, warnings = true) {
  render(<ProductWarningsProvider value={warnings}><FastCompleteSheet service={SERVICE} request={makeRequest(taurusYearly, products)} onClose={() => {}} /></ProductWarningsProvider>);
  await screen.findByRole('button', { name: /LESCO Crosscheck Plus/ });
}
const taurusTile = () => screen.queryByRole('button', { name: /^Taurus SC/ });

describe('FastCompleteSheet Taurus yearly limit', () => {
  test('no application fits: the house mix opens without Taurus and says so; Crosscheck and the surfactant stay', async () => {
    await open(FULL);
    expect(taurusTile()).toBeNull();
    expect(screen.getByRole('button', { name: /LESCO 90\/10 Nonionic Surfactant/ })).toBeTruthy();
    expect(screen.getByText("Skip Navigator and Taurus: yearly label limit reached (2 this year).")).toBeTruthy();
  });

  test('only another 0.03% would fit: the house mix is 0.06%, so it opens without Taurus and says so', async () => {
    await open({ high: 0, low: 3, count: 3, eligible: true, eligibleHigh: false, year: 2026 });
    expect(taurusTile()).toBeNull();
    expect(screen.getByText('Skip Navigator and Taurus: yearly label limit reached (3 this year).')).toBeTruthy();
  });

  test('more gallons at the house mix is still one treatment: 8 gal on the second visit says nothing', async () => {
    await open(ROOM);
    typeGallons('Taurus SC', '8');
    expect(screen.getByRole('button', { name: 'Taurus SC — 8 gal · 6.4 fl oz' })).toBeTruthy();
    expect(screen.queryByText(/yearly (Navigator )?limit/)).toBeNull();
  });

  test('room under the label: Taurus stays on the mix and nothing is said', async () => {
    await open(ROOM);
    expect(taurusTile()).toBeTruthy();
    expect(screen.queryByText(/yearly (Navigator )?limit/)).toBeNull();
  });

  test('unknown count (null, or no key from an older server): the mix opens without Taurus and says the count is unavailable', async () => {
    for (const unknown of [null, undefined]) {
      await open(unknown);
      expect(taurusTile()).toBeNull();
      expect(screen.getByRole('button', { name: /LESCO Crosscheck Plus/ })).toBeTruthy();
      expect(screen.getByText(UNKNOWN_LINE)).toBeTruthy();
      cleanup();
    }
  });

  // Owner 2027-01-01: Navigator replaces Taurus once a bottle is in stock; the two share the yearly count.
  const NAVIGATOR = { id: 'navigator', name: 'Navigator SC', category: 'insecticide', active_ingredient: 'fipronil', default_rate: '0.4-0.8', default_unit: 'fl_oz/gal', inventory_unit: 'fl_oz' };
  const withNavigator = (stock) => [...CATALOG, { ...NAVIGATOR, inventory_on_hand: stock }];
  const navigatorTile = () => screen.queryByRole('button', { name: /^Navigator SC/ });

  test.each([[null, false], ['0.0000', false], ['78.0000', true]])('Navigator stock of %s: the mix opens on Navigator %s', async (stock, navigator) => {
    await open(ROOM, withNavigator(stock));
    expect(Boolean(navigatorTile())).toBe(navigator);
    expect(Boolean(taurusTile())).toBe(!navigator);
  });

  test('with two treatments already down this year, the mix opens with neither product', async () => {
    await open(FULL, withNavigator('78.0000'));
    expect(navigatorTile()).toBeNull();
    expect(taurusTile()).toBeNull();
  });

  test('with product warnings off nothing is said of the year: Taurus is still left out, and can still be added', async () => {
    await open(FULL, CATALOG, false);
    expect(taurusTile()).toBeNull();
    pickProduct(/^Taurus SC\b/);
    expect(taurusTile()).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/yearly|Skip Navigator/);
  });

  test('adding Taurus back from the picker when none fits warns, and the warning replaces the left-out line', async () => {
    await open(FULL);
    pickProduct(/^Taurus SC\b/);
    expect(screen.getByText("Over the label's yearly Navigator limit at this home. Navigator, Taurus and Termidor SC share one yearly count.")).toBeTruthy();
    expect(screen.queryByText(/Skip Navigator/)).toBeNull();
  });

  test('adding Taurus back from the picker when the count is unknown keeps a warn-only unknown-history notice', async () => {
    await open(null);
    pickProduct(/^Taurus SC\b/);
    expect(screen.getByText("This year's Navigator count is unavailable. Confirm this home is still within the label's yearly limit before applying. Navigator, Taurus and Termidor SC share one yearly count.")).toBeTruthy();
  });

  test('with product warnings off a count that did not load is still said', async () => {
    await open(null, CATALOG, false);
    pickProduct(/^Taurus SC\b/);
    expect(screen.getByText("This year's Navigator count is unavailable.")).toBeTruthy();
  });

  test.each([[true], [undefined]])('with product warnings off a mosquito note is said only when past sprays did not load (%s)', async (mixUnread) => {
    const note = 'Past sprays didn’t load. Check what went down here last before you spray.';
    const base = makeRequest(undefined);
    const request = vi.fn(async (path) => ({ ...(await base(path)), ...(path.includes('/pest-recap/context') ? { dosageHints: { mixNote: note, mixUnread } } : {}) }));
    render(<ProductWarningsProvider value={false}><FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} /></ProductWarningsProvider>);
    await screen.findByRole('button', { name: /LESCO Crosscheck Plus/ });
    expect(document.body.textContent.includes(note)).toBe(mixUnread === true);
  });
});
