/**
 * Waves Pest Insider audience (services/pest-insider/audience.js): the fixed customer holdout
 * and the address key the sender checks before it mails a reader.
 */
const crypto = require('crypto');
const {
  isHeldOut, addressKey, isAddressKey, HOLDOUT_PERCENT, HOLDOUT_SALT,
} = require('../services/pest-insider/audience');

// Synthetic customer ids (no real customers): the first two hash into the holdout, the last two do not.
const HELD = ['a9f7e979-65d6-cf79-9a52-9102a973b8b9', '4d3a21d8-c684-c09c-19b9-3be911827fd5'];
const KEPT = ['b0fce403-c178-fa57-404c-1cc4176547a8', '9ab62b5e-f34a-9854-38bf-df7ee0102229'];

describe('isHeldOut', () => {
  test('the salt and the share are the ones the measurement depends on', () => {
    expect(HOLDOUT_SALT).toBe('waves-pest-insider-holdout-v1');
    expect(HOLDOUT_PERCENT).toBe(10);
  });

  test('pinned customers stay in or out of the holdout (a salt change would move them)', () => {
    for (const id of HELD) expect(isHeldOut(id)).toBe(true);
    for (const id of KEPT) expect(isHeldOut(id)).toBe(false);
  });

  test('a subscriber with no customer is never held out', () => {
    for (const id of [null, undefined, '']) expect(isHeldOut(id)).toBe(false);
  });

  test('the same customer gets the same answer every time, and about 10% are held out', () => {
    let held = 0;
    const total = 20000;
    for (let i = 0; i < total; i += 1) {
      const id = crypto.createHash('md5').update(`synthetic-${i}`).digest('hex');
      const first = isHeldOut(id);
      expect(isHeldOut(id)).toBe(first);
      if (first) held += 1;
    }
    expect(held / total).toBeGreaterThan(0.085);
    expect(held / total).toBeLessThan(0.115);
  });
});

test('isAddressKey accepts only addressKey\'s form: 32 lower-case hex characters', () => {
  expect(isAddressKey(addressKey('a@b.com'))).toBe(true);
  ['key-1', '', 'BF6A6E734818AB4C5A2EB5612E010E04', addressKey('a@b.com').slice(1), null, undefined, 42].forEach((value) => {
    expect(isAddressKey(value)).toBe(false);
  });
});

test('addressKey: one fixed key per mailbox, whatever the case or spaces; none for an empty address', () => {
  // Pinned: a new prefix gives every address a new key, and a queued issue would then skip everyone.
  expect(addressKey('a@b.com')).toBe('bf6a6e734818ab4c5a2eb5612e010e04');
  expect(addressKey('  A@B.COM ')).toBe(addressKey('a@b.com'));
  expect(addressKey('a@b.co')).not.toBe(addressKey('a@b.com'));
  for (const empty of ['', '   ', null, undefined]) expect(addressKey(empty)).toBeNull();
});
