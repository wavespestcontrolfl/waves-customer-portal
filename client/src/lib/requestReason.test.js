import { describe, expect, it } from 'vitest';
import { READ_FAULT, SAVE_FAULT, midSentence, notDone, requestReason, thenTryAgain } from './requestReason';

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
  it('an answer that arrived but could not be read says that, never that the server refused', () => {
    expect(requestReason(undefined, 200)).toBe('The answer could not be read.');
  });
  it('fits inside a longer sentence, and never says both "check first" and "Try again."', () => {
    expect(`Refresh failed: ${midSentence(READ_FAULT)}. Showing 24 hours.`).toBe('Refresh failed: The server had a problem. Try again. Showing 24 hours.');
    expect(thenTryAgain('The visit is closed')).toBe('The visit is closed. Try again.');
    expect(thenTryAgain(READ_FAULT)).toBe(READ_FAULT);
    expect(thenTryAgain(SAVE_FAULT)).toBe(SAVE_FAULT);
  });
});

describe('notDone', () => {
  it('says what did not happen, then why, as sentences', () => {
    expect(notDone('The template could not load', 'template not found')).toBe('The template could not load. Template not found.');
    expect(notDone('The draft could not be saved', SAVE_FAULT)).toBe(`The draft could not be saved. ${SAVE_FAULT}`);
    expect(notDone('Automations could not load', undefined)).toBe('Automations could not load.');
  });
});
