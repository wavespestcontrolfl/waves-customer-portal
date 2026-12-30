import { describe, expect, it } from 'vitest';
import { READ_FAULT, SAVE_FAULT, requestReason } from './requestReason';

describe('requestReason', () => {
  it("keeps the server's own reason", () => {
    expect(requestReason('This week is approved.', 409, 'POST')).toBe('This week is approved.');
    expect(requestReason('Stripe is down.', 503, 'POST')).toBe('Stripe is down.');
  });
  it.each(['Internal server error', '<!DOCTYPE html><html>524</html>', '', undefined])('a fault with no reason (%s): a save says to check first, a read says to try again', (text) => {
    expect(requestReason(text, 500, 'POST')).toBe(SAVE_FAULT);
    expect(requestReason(text, 500)).toBe(READ_FAULT);
  });
  it('a refusal with no reason says so, with the code', () => {
    expect(requestReason('', 422, 'PUT')).toBe('The server turned this down and gave no reason (422).');
  });
});
