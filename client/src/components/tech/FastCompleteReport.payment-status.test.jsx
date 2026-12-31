// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { CollectPayment } from './FastCompleteReport';
import { SavedView } from './FastCompleteParts';

vi.mock('../schedule/MobilePaymentSheet', () => ({
  default: ({ onChargeSuccess, onPrepaidRecorded, onClose }) => (
    <div>
      <button onClick={() => onChargeSuccess({ status: 'processing' })}>Pending bank</button>
      <button onClick={() => onChargeSuccess({ status: 'paid' })}>Settled</button>
      <button onClick={() => onChargeSuccess({ status: 'prepaid', covered_by_credit: true })}>Account credit</button>
      <button onClick={() => onChargeSuccess({ paymentIntentId: 'pi_fixture' })}>Intent only</button>
      <button onClick={() => onPrepaidRecorded({ method: 'cash' })}>Record cash</button>
      <button onClick={onClose}>Cancel</button>
    </div>
  ),
}));

afterEach(cleanup);

const result = { invoiceId: 'inv-fixture', invoiceStatus: 'sent', invoiceTotal: 50 };
const openPayment = () => fireEvent.click(screen.getByRole('button', { name: /Take payment now/ }));

test.each([
  ['Pending bank', 'Payment processing.'],
  ['Settled', 'Payment collected.'],
  ['Account credit', 'Covered by account credit.'],
  ['Intent only', 'Payment submitted. Check the invoice for status.'],
  ['Record cash', 'Payment recorded.'],
])('the visit summary reports %s without offering another payment', (choice, message) => {
  const onCollected = vi.fn();
  render(<CollectPayment result={result} onCollected={onCollected} />);
  openPayment();
  fireEvent.click(screen.getByRole('button', { name: choice }));
  expect(screen.getByRole('status').textContent).toBe(message);
  expect(screen.queryByRole('button', { name: /Take payment now/ })).toBeNull();
  expect(onCollected).toHaveBeenCalledTimes(1);
});

test('cancel keeps the payment option and reports no successful payment', () => {
  const onCollected = vi.fn();
  render(<CollectPayment result={result} onCollected={onCollected} />);
  openPayment();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('button', { name: /Take payment now/ })).toBeTruthy();
  expect(onCollected).not.toHaveBeenCalled();
});

test('closing the payment screen on a bill whose link was texted leaves a second visit’s unpaid bill offered', () => {
  const texted = { ...result, completionSmsType: 'service_complete_with_invoice', completionSmsStatus: 'sent' };
  render(
    <SavedView stay service={{ id: 'visit-1' }} response={texted} onCompleted={vi.fn()}>
      <CollectPayment result={texted} />
      <CollectPayment result={{ ...result, invoiceId: 'inv-bait', invoiceTotal: 30 }} opens={false} />
    </SavedView>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getAllByRole('button', { name: /Take payment now/ }).map((button) => button.textContent)).toEqual(['Take payment now ($30.00)']);
});
