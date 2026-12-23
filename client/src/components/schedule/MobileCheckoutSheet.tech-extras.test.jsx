// @vitest-environment jsdom
// GATE_TECH_PRICE_CHANGES (owner 2026-12-23): a technician adds an item or discount at checkout and says why.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MobileCheckoutSheet from './MobileCheckoutSheet';

vi.mock('../../hooks/useCustomerCards', () => ({
  useCustomerCards: () => ({ cards: null }), chargeableCardOnFile: () => null, cardOnFileTitle: () => '', isCardExpired: () => false,
}));
vi.mock('../../hooks/useDiscountStacking', () => ({ useDiscountStackingState: () => ({ enabled: false, known: true, retry: vi.fn() }) }));

const SERVICE = {
  id: 'svc-1', serviceType: 'Quarterly Pest Control', serviceTypeDisplay: 'Quarterly Pest Control', estimatedPrice: 115,
  scheduledDate: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }),
};
let invoiceReply;
let sent;
beforeEach(() => {
  sent = [];
  invoiceReply = () => new Response(JSON.stringify({ invoiceId: 'inv-1', total: 160 }), { status: 200 });
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (String(url).endsWith('/invoice')) { sent.push(JSON.parse(options.body)); return invoiceReply(); }
    if (String(url).endsWith('/admin/schedule/svc-1/checkout-services')) return new Response(JSON.stringify({ services: [{ id: 's1', name: 'Nest removal', pricing_type: 'fixed', base_price: 45 }] }), { status: 200 });
    return new Response(JSON.stringify({ discounts: [{ id: 'd1', name: 'Neighbor', discount_type: 'fixed_amount', amount: 15 }] }), { status: 200 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = (props) => render(<MobileCheckoutSheet service={SERVICE} isAdmin={false} canEditPrice onClose={() => {}} {...props} />);
const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add Item or Discount' }));
async function answer(value, button) {
  fireEvent.change(await screen.findByRole('textbox', { name: /Amount|Label/ }), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: button }));
}

it('a technician adds a custom item and a saved discount, and the reason goes with the charge', async () => {
  const onChargeSuccess = vi.fn();
  open({ onChargeSuccess });
  expect(screen.queryByLabelText('Reason')).not.toBeInTheDocument();
  add();
  fireEvent.click(screen.getByRole('button', { name: 'Custom Amount' }));
  await answer('60', 'Continue');
  await answer('Wasp nest', 'Add item');
  expect(await screen.findByText('Wasp nest')).toBeInTheDocument();
  add();
  fireEvent.click(await screen.findByRole('button', { name: /Neighbor/ }));
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: ' Nest by the door ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Charge $160.00' }));
  await waitFor(() => expect(onChargeSuccess).toHaveBeenCalledTimes(1));
  expect(sent[0].reason).toBe('Nest by the door');
  expect(sent[0].extraLineItems.map((line) => [line.description, line.amount])).toEqual([['Wasp nest', 60], ['Neighbor', -15]]);
});

it('a technician adds a service from the visit\'s own list', async () => {
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Add Service' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Nest removal/ }));
  expect(await screen.findByRole('button', { name: 'Charge $160.00' })).toBeInTheDocument();
  expect(screen.getByLabelText('Reason')).toBeInTheDocument();
});

it('says so when the reason is missing, and keeps the added lines', async () => {
  invoiceReply = () => new Response(JSON.stringify({ error: 'Say why you added this.' }), { status: 422 });
  open();
  add();
  fireEvent.click(await screen.findByRole('button', { name: /Neighbor/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Charge $100.00' }));
  expect(await screen.findByText(/Say why you added this/)).toBeInTheDocument();
  expect(screen.getByText('Neighbor')).toBeInTheDocument();
});

it('with price changes off a technician adds nothing; the office adds without a reason', async () => {
  open({ canEditPrice: false });
  expect(screen.queryByRole('button', { name: 'Add Item or Discount' })).not.toBeInTheDocument();
  cleanup();
  open({ isAdmin: true, canEditPrice: false });
  add();
  fireEvent.click(await screen.findByRole('button', { name: /Neighbor/ }));
  expect(screen.queryByLabelText('Reason')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Charge $100.00' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).not.toHaveProperty('reason');
});
