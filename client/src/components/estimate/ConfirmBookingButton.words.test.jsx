// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { busyWords, confirmWords, useWalletBooking } from './ConfirmBookingButton';

describe('the final button names what the tap does', () => {
  const bank = { methodType: 'us_bank_account' };
  const card = { methodType: 'card' };
  it.each([
    [{ capture: null }, null],
    [{ capture: bank }, 'Confirm booking & save bank account'],
    [{ capture: card }, 'Confirm booking & save card'],
    [{ capture: { ...bank, saved: true } }, 'Confirm booking'],
    [{ capture: { ...bank, saved: true }, prepay: true }, 'Confirm & pay the 12-month plan'],
    [{ capture: card, prepay: true, prepayAfterVisit: true }, 'Confirm the 12-month plan'],
  ])('%o', (input, words) => expect(confirmWords(input)).toBe(words));

  it('never says "booking" while a method is only being saved', () => {
    expect(busyWords({ ...bank, saving: true })).toBe('Saving your bank account…');
    expect(busyWords({ ...card, saving: true })).toBe('Saving your card…');
    expect(busyWords(bank)).toBe('Booking your visit…');
    expect(busyWords(null)).toBe('Booking your visit…');
  });
});

describe('a wallet tap books once, and only when nothing else comes first', () => {
  const idle = { ready: true, agreed: true, methodType: 'card', savedNow: false };
  const saved = { ...idle, savedNow: true };
  const start = (props) => {
    const onBook = vi.fn();
    const hook = renderHook((p) => useWalletBooking({ blockers: [], capture: idle, onBook, ...p }), { initialProps: props });
    return { onBook, ...hook };
  };

  it('books when the wallet card is saved, and never a second time for that card', () => {
    const { onBook, rerender, result } = start({});
    expect(result.current).toBe(true);
    expect(onBook).not.toHaveBeenCalled();
    rerender({ capture: { ...saved, ready: false } }); // still saving
    expect(onBook).not.toHaveBeenCalled();
    rerender({ capture: saved });
    rerender({ capture: { ...saved, ready: false } });
    rerender({ capture: saved });
    expect(onBook).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the plan is switched', { blockers: [true] }, { blockers: [false] }],
    ['a missing email is filled in', { data: { contactGaps: { email: true } } }, { data: { contactGaps: { email: false } } }],
  ])('does not book later, when %s', (_, before, after) => {
    const { onBook, rerender, result } = start(before);
    expect(result.current).toBe(false);
    rerender({ ...before, capture: saved });
    rerender({ ...after, capture: saved });
    expect(onBook).not.toHaveBeenCalled();
  });

  it('books a wallet card that replaces a bank saved a moment ago', () => {
    const { onBook, rerender } = start({});
    const bank = { ...saved, methodType: 'us_bank_account' };
    rerender({ capture: bank });
    rerender({ capture: bank }); // the new form has not reported yet
    rerender({ capture: { ...idle, ready: false, agreed: false } });
    expect(onBook).not.toHaveBeenCalled();
    rerender({ capture: saved });
    expect(onBook).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a bank saved at the tick', { capture: { ...saved, methodType: 'us_bank_account' } }],
    ['an unticked box', { capture: { ...saved, agreed: false } }],
    ['a card saved before a reload', { capture: { ...idle, saved: true } }],
    ['no payment form', { capture: null }],
  ])('never books for %s', (_, props) => {
    const { onBook, rerender } = start({});
    rerender(props);
    expect(onBook).not.toHaveBeenCalled();
  });
});
