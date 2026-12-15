const fs = require('fs');
const path = require('path');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const db = require('../models/db');
const { persistAudit, ENTRY_POINT_MAX_LEN, _internals } = require('../services/messaging/audit');

function walkJs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

describe('messaging audit entry_point width and clamping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('preserves 33-42 character entry points untruncated and clamps >80 chars to ENTRY_POINT_MAX_LEN', async () => {
    const inserted = [];
    db.mockImplementation(() => ({
      insert: jest.fn((row) => {
        inserted.push(row);
        return { returning: jest.fn(async () => [{ id: 'audit-1' }]) };
      }),
    }));

    const baseInput = {
      to: '+19415550199',
      body: 'Reminder test',
      audience: 'customer',
      purpose: 'appointment_reminder_24h',
      channel: 'sms',
    };

    const longKnown = 'call_booking_contact_confirmation_deferred';
    expect(longKnown.length).toBe(42);
    await persistAudit({ input: { ...baseInput, entryPoint: longKnown } });
    expect(inserted[0].entry_point).toBe(longKnown);

    const overMax = 'x'.repeat(ENTRY_POINT_MAX_LEN + 25);
    await persistAudit({ input: { ...baseInput, entryPoint: overMax } });
    expect(inserted[1].entry_point).toBe('x'.repeat(ENTRY_POINT_MAX_LEN));
    expect(_internals.clampEntryPoint(null)).toBeNull();
    expect(_internals.clampEntryPoint('')).toBeNull();
  });

  test('every literal entryPoint / entry_point in server/services and server/routes fits within ENTRY_POINT_MAX_LEN', () => {
    const roots = [
      path.resolve(__dirname, '../services'),
      path.resolve(__dirname, '../routes'),
    ];
    const re = /\bentry(?:Point|_point)\s*:\s*'([^']+)'/g;
    const offending = [];
    for (const root of roots) {
      for (const file of walkJs(root)) {
        const src = fs.readFileSync(file, 'utf8');
        for (const match of src.matchAll(re)) {
          if (match[1].length > ENTRY_POINT_MAX_LEN) {
            offending.push(`${path.relative(path.resolve(__dirname, '..'), file)}: ${match[1]} (${match[1].length})`);
          }
        }
      }
    }
    expect(offending).toEqual([]);
  });
});
