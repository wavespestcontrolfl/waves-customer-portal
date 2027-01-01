import { describe, expect, it } from 'vitest';
import { busyWords, confirmWords } from './ConfirmBookingButton';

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
