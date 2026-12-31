// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import MarkPrepaidModal from './MarkPrepaidModal';

vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => true }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const visit = { id: 'visit-1', customerName: 'Test Customer', serviceType: 'Pest Control', estimatedPrice: 120 };

async function saved(service, act) {
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({}) });
  const onSaved = vi.fn();
  render(<MarkPrepaidModal service={service} onClose={() => {}} onSaved={onSaved} />);
  act?.();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(post.mock.calls[0][0]).toMatch(/\/admin\/schedule\/visit-1\/prepaid$/);
  return JSON.parse(post.mock.calls[0][1].body);
}

it('saves one visit with the picked method, the note and the receipt', async () => {
  const body = await saved(visit, () => {
    fireEvent.click(screen.getByRole('button', { name: 'Zelle' }));
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: ' Paid at the door ' } });
  });
  expect(body).toEqual({ amount: 120, method: 'zelle', note: 'Paid at the door', emailReceipt: true });
});

it('sends no receipt request when the receipt box is cleared', async () => {
  const body = await saved(visit, () => fireEvent.click(screen.getByLabelText(/receipt/)));
  expect(body).toEqual({ amount: 120, method: 'cash', note: null });
});

it('saves the plan total for a recurring visit, and one visit once the plan box is cleared', async () => {
  const service = { ...visit, isRecurring: true, recurringPattern: 'quarterly' };
  expect(await saved(service)).toEqual({ amount: 480, method: 'cash', note: null, applyToSeries: true });
  cleanup(); vi.restoreAllMocks();
  const one = await saved(service, () => fireEvent.click(screen.getByLabelText('Apply to entire quarterly plan')));
  expect(one).toEqual({ amount: 120, method: 'cash', note: null, emailReceipt: true });
});
