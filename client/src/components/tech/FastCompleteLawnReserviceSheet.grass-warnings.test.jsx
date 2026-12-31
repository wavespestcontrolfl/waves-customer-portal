// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import FastCompleteLawnReserviceSheet from './FastCompleteLawnReserviceSheet';
import { ProductWarningsProvider } from '../ProductWarnings';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const CATALOG = [
  { id: 'celsius', name: 'Celsius WG', category: 'herbicide', formulation: 'WG' },
  { id: 'talak', name: 'Talak 7.9%', category: 'insecticide', formulation: 'SC' },
];

const CONTEXT = {
  enabled: true,
  eligible: true,
  reason: null,
  service: {
    id: 'svc-lawn',
    customerId: 'cust-1',
    propertyId: 'prop-1',
    catalogServiceId: 'cat-lawn',
    serviceKey: 'lawn_re_service',
    serviceType: 'Lawn Care Re-Service',
    scheduledDate: '2026-10-04',
    address: { line1: '123 Main St' },
    status: 'confirmed',
  },
  customerRequest: { text: 'Weeds back.', pests: ['Weeds'] },
  products: CATALOG,
  methods: [
    { value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false },
  ],
  lawnSqft: 6400,
  lastVisit: {
    serviceRecordId: 'rec-1',
    serviceDate: '2026-09-20',
    serviceType: 'Lawn Care',
    products: [
      { productId: 'celsius', name: 'Celsius WG', totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null },
      { productId: 'talak', name: 'Talak 7.9%', totalAmount: 4, amountUnit: 'fl_oz', method: 'spot_treatment', areaValue: null, areaUnit: null },
    ],
  },
  grassProductWarnings: {
    grassType: 'bahia',
    grassLabel: 'Bahia',
    otherGrasses: [],
    rules: [
      {
        key: 'celsius_wg',
        pattern: '\\bcelsius\\b',
        message: 'Celsius WG: NOT labeled for Bahiagrass and kills carpetgrass. Do not spray on Bahia or carpetgrass patches.',
        severity: 'warning',
      },
    ],
  },
};

describe('FastCompleteLawnReserviceSheet grass & product warnings', () => {
  it('preserves grassProductWarnings from fast-context and renders the warning inside ProductEditor when activated', async () => {
    const request = vi.fn(async (reqPath) => (reqPath.endsWith('/lawn-reservice/fast-context') ? CONTEXT : {}));
    render(
      <FastCompleteLawnReserviceSheet
        service={{ id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Re-Service', address: '123 Main St', timeLabel: '2:00 PM' }}
        request={request}
        onClose={() => {}}
      />,
    );

    const celsiusTile = await screen.findByRole('button', { name: /^Celsius WG/ });
    fireEvent.click(celsiusTile);
    fireEvent.click(screen.getByRole('button', { name: /^Talak 7\.9%/ }));

    const warningText = 'Celsius WG: NOT labeled for Bahiagrass and kills carpetgrass. Do not spray on Bahia or carpetgrass patches.';
    expect(within(screen.getByRole('group', { name: 'Celsius WG' })).getByText(warningText)).toBeTruthy();
    expect(within(screen.getByRole('group', { name: 'Talak 7.9%' })).queryByText(warningText)).toBeNull();
  });

  it.each([['bahia', true], ['st_augustine', false]])('with product warnings off, Celsius says to stay off a lawn recorded as %s: %s', async (grassType, says) => {
    const context = { ...CONTEXT, grassProductWarnings: { ...CONTEXT.grassProductWarnings, grassType, otherGrasses: ['bahiagrass'] } };
    const request = vi.fn(async (reqPath) => (reqPath.endsWith('/lawn-reservice/fast-context') ? context : {}));
    render(<ProductWarningsProvider value={false}><FastCompleteLawnReserviceSheet service={{ id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Re-Service', address: '123 Main St' }} request={request} onClose={() => {}} /></ProductWarningsProvider>);
    const line = 'Celsius: Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.';
    fireEvent.click(await screen.findByRole('button', { name: /^Talak 7\.9%/ }));
    expect(screen.queryByText(line)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Celsius WG/ }));
    expect(!!within(screen.getByRole('group', { name: 'Celsius WG' })).queryByText(line)).toBe(says);
  });

  it('says nothing else of the grass with product warnings off, and the product still goes on', async () => {
    const request = vi.fn(async (reqPath) => (reqPath.endsWith('/lawn-reservice/fast-context') ? CONTEXT : {}));
    render(<ProductWarningsProvider value={false}><FastCompleteLawnReserviceSheet service={{ id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Re-Service', address: '123 Main St' }} request={request} onClose={() => {}} /></ProductWarningsProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /^Celsius WG/ }));
    expect(screen.getByRole('group', { name: 'Celsius WG' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/NOT labeled/);
  });

  it.each([[true, 1], [false, 0]])('the weed mix says its yearly limit only while product warnings are on (%s)', async (on, times) => {
    const note = 'Celsius yearly limit reached; Celsius WG is used in its place.';
    const weedMix = { mixes: [{ items: [{ productId: 'celsius', name: 'Celsius WG', ratePer1000: 0.057, unit: 'oz', carrierGalPer1000: 2 }], note }], sprays: [] };
    const request = vi.fn(async (reqPath) => (reqPath.endsWith('/lawn-reservice/fast-context') ? { ...CONTEXT, weedMix, lastVisitProducts: null } : {}));
    render(<ProductWarningsProvider value={on}><FastCompleteLawnReserviceSheet service={{ id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Re-Service', address: '123 Main St' }} request={request} onClose={() => {}} /></ProductWarningsProvider>);
    await screen.findByRole('button', { name: /^Talak 7\.9%/ });
    expect(screen.queryAllByText(note)).toHaveLength(times);
  });

  it('the weed mix says Celsius stays off Bahia beside its amounts, before it is on the visit', async () => {
    const weedMix = { mixes: [{ items: [{ productId: 'celsius', name: 'Celsius WG', ratePer1000: 0.057, unit: 'oz', carrierGalPer1000: 2 }], note: null }], sprays: [] };
    const request = vi.fn(async (reqPath) => (reqPath.endsWith('/lawn-reservice/fast-context') ? { ...CONTEXT, weedMix, lastVisitProducts: null } : {}));
    render(<ProductWarningsProvider value={false}><FastCompleteLawnReserviceSheet service={{ id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Re-Service', address: '123 Main St' }} request={request} onClose={() => {}} /></ProductWarningsProvider>);
    expect((await screen.findByRole('group', { name: 'Weed spots' })).textContent).toMatch(/Celsius: Not on Bahia\. Use Three-Way/);
  });
});
