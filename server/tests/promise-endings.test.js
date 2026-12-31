/** What each ending of a promise needs (server/services/promise-endings.js, owner 2026-12-30). */
const { readEnding, NOT_NEEDED } = require('../services/promise-endings');

const NOW = new Date('2026-12-30T15:00:00Z');
const waves = { party: 'waves', kind: 'other' };
const read = (body, promise = waves) => readEnding(body, promise, NOW);

describe('how a Waves promise ends', () => {
  test('not needed takes one of the reasons, and nothing else', () => {
    for (const ending of NOT_NEEDED) expect(read({ action: 'dismiss', ending })).toMatchObject({ action: 'dismiss', ending });
    for (const ending of [undefined, null, '', 'because']) {
      expect(() => read({ action: 'dismiss', ending })).toThrow(expect.objectContaining({ status: 400, message: 'Say why this promise is not needed' }));
    }
  });

  test('a move needs a date still ahead and the customer told', () => {
    const due_at = '2027-01-02T15:00:00.000Z';
    expect(read({ action: 'move', due_at, customer_told: true })).toEqual({ action: 'edit', due_at, due_type: 'deadline', moved: true });
    for (const bad of [undefined, null, 'soon', '2026-12-30T14:59:00Z']) {
      expect(() => read({ action: 'move', due_at: bad, customer_told: true })).toThrow('Pick a new date that has not passed');
    }
    for (const told of [undefined, false, 'false']) {
      expect(() => read({ action: 'move', due_at, customer_told: told })).toThrow('Tell the customer the new date first');
    }
  });

  test('a new date with no offset is Eastern time', () => {
    expect(read({ action: 'move', due_at: '2026-12-30T10:30', customer_told: true })).toMatchObject({ due_at: '2026-12-30T15:30:00.000Z' });
  });

  test('a move changes the date and never the wording', () => {
    expect(() => read({ action: 'move', due_at: '2027-01-02T15:00:00.000Z', customer_told: true, description: 'Call them back' })).toThrow('Moving a promise changes only its date');
  });

  test('a promised reschedule link is not moved: the worker that sends it leaves an edited one alone', () => {
    expect(() => read({ action: 'move', due_at: '2027-01-02T15:00:00.000Z', customer_told: true }, { party: 'waves', kind: 'send_reschedule_link' })).toThrow('A reschedule link is sent by itself and cannot be moved');
  });

  test('done records how it was kept, and refuses a made-up way', () => {
    expect(read({ action: 'fulfill', ending: 'call' })).toMatchObject({ action: 'fulfill', ending: 'call' });
    expect(() => read({ action: 'fulfill', ending: 'magic' })).toThrow('Say how this promise was kept');
    // The Voicemail tab's Done closes the callback with the message itself.
    expect(read({ action: 'fulfill' })).toMatchObject({ action: 'fulfill' });
  });

  test("a customer's own promise is dismissed without a reason", () => {
    expect(read({ action: 'dismiss' }, { party: 'customer' })).toEqual({ action: 'dismiss', due_at: undefined });
  });
});
