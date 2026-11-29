'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../utils/email-equivalence', () => ({ suppressionCoversEmail: jest.fn(() => () => {}) }));
jest.mock('../services/email-resubscribe', () => ({ maskEmail: jest.fn((e) => `${e[0]}***@${e.split('@')[1]}`) }));

const db = require('../models/db');
const { bounceStatus } = require('../services/email-bounce-notice');

function fakeDbh(firstRow) {
  const calls = [];
  const dbh = jest.fn(() => {
    const b = {
      where: (arg, ...rest) => {
        if (typeof arg === 'function') arg.call(b);
        else calls.push(['where', arg, ...rest]);
        return b;
      },
      orWhere: (...args) => { calls.push(['orWhere', ...args]); return b; },
      orWhereNull: (...args) => { calls.push(['orWhereNull', ...args]); return b; },
      whereRaw: (...args) => { calls.push(['whereRaw', ...args]); return b; },
      first: async () => firstRow,
    };
    return b;
  });
  dbh.calls = calls;
  return dbh;
}

describe('email-bounce-notice bounceStatus', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns masked bounced status when an active bounce/invalid suppression covers the email', async () => {
    const dbh = fakeDbh({ id: 'sup-1' });
    const res = await bounceStatus(' Pat@Example.com ', { dbh });
    expect(res).toEqual({ bounced: true, maskedEmail: 'p***@example.com' });
    expect(dbh.calls.some((c) => c[0] === 'whereRaw' && String(c[1]).includes('suppression_type'))).toBe(true);
    expect(dbh.calls.some((c) => c[0] === 'whereRaw' && String(c[1]).includes("= 'bounce'"))).toBe(true);
  });

  test('returns null when no bounce suppression exists or email is invalid', async () => {
    expect(await bounceStatus('pat@example.com', { dbh: fakeDbh(null) })).toBeNull();
    expect(await bounceStatus('not-an-email', { dbh: fakeDbh({ id: 'sup-1' }) })).toBeNull();
    expect(db).not.toHaveBeenCalled();
  });
});
