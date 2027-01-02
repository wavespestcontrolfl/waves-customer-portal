// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADMIN_OFFLINE_QUOTE_NOTES_PREFIX,
  ADMIN_OFFLINE_SCHEDULE_CACHE_KEY,
  STAFF_OFFLINE_PASS_KEY,
  STAFF_OFFLINE_PASS_MAX_AGE_MS,
  STAFF_OFFLINE_PASS_VERSION,
  clearStaffDeviceData,
  etDateString,
  loadStaffOfflinePass,
  saveStaffOfflinePass,
} from './adminAuth';
import {
  OFFLINE_SCHEDULE_MAX_AGE_MS,
  allowedOfflineScheduleDates,
  listOfflineQuoteNotes,
  loadOfflineScheduleSnapshot,
  formatOfflineSnapshotTime,
  offlineBlockMessage,
  removeOfflineQuoteNote,
  saveOfflineQuoteNote,
  saveOfflineScheduleSnapshot,
} from './adminOfflineCore';
import { isFieldPath, isOfflineCorePath } from './adminBookmarkMeta';
import { accessLinesOf } from './schedule-access';

function makeJwt(expSec, sig = 'sig-offline') {
  const encode = (v) => btoa(JSON.stringify(v)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${encode({ alg: 'HS256' })}.${encode({ exp: expSec })}.${sig}`;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('adminBookmarkMeta offline core paths', () => {
  it('allows Today, Schedule/Dispatch, Quotes/Estimates/Pipeline, and More offline while blocking office-only routes', () => {
    for (const p of ['/admin/today', '/admin/schedule', '/admin/dispatch', '/admin/quotes', '/admin/estimates', '/admin/pipeline', '/admin/more', '/ADMIN/SCHEDULE']) {
      expect(isOfflineCorePath(p)).toBe(true);
    }
    for (const p of ['/admin/dashboard', '/admin/billing', '/admin/customers', '/admin/messages', '/admin/settings', '/admin/agents']) {
      expect(isOfflineCorePath(p)).toBe(false);
    }
    expect(isFieldPath('/admin/today')).toBe(true);
    expect(isFieldPath('/admin/schedule')).toBe(false);
  });
});

describe('staff offline pass 12-hour cap and same-day ET check', () => {
  const morningEt = Date.parse('2026-12-02T14:00:00Z'); // 9:00 AM ET Dec 2
  const laterSameDayEt = Date.parse('2026-12-03T01:00:00Z'); // 8:00 PM ET Dec 2 (11h later, same ET day)
  const over12hSameDay = morningEt + STAFF_OFFLINE_PASS_MAX_AGE_MS + 60_000;
  const nextEtDay = Date.parse('2026-12-03T05:05:00Z'); // 12:05 AM ET Dec 3 (only 4h after 8 PM ET)
  const adminProfile = { id: 'admin-1', name: 'Owner', role: 'admin' };

  it('unlocks within 12 hours on the same ET date and fails closed past 12h or across midnight ET', () => {
    const token = makeJwt(Math.floor(Date.parse('2026-12-04T00:00:00Z') / 1000));
    saveStaffOfflinePass(token, adminProfile, morningEt);

    const stored = JSON.parse(localStorage.getItem(STAFF_OFFLINE_PASS_KEY));
    expect(stored.v).toBe(STAFF_OFFLINE_PASS_VERSION);
    expect(stored.verifiedEtDate).toBe('2026-12-02');

    expect(loadStaffOfflinePass(token, laterSameDayEt)).toEqual(adminProfile);
    expect(loadStaffOfflinePass(token, over12hSameDay)).toBeNull();

    // Verified at 8 PM ET Dec 2, reopened at 12:05 AM ET Dec 3 (4h later, next ET day): must fail closed.
    saveStaffOfflinePass(token, adminProfile, laterSameDayEt);
    expect(loadStaffOfflinePass(token, nextEtDay)).toBeNull();
  });

  it('rejects legacy v2 passes without same-day ET verification', () => {
    const token = makeJwt(Math.floor(Date.parse('2026-12-04T00:00:00Z') / 1000));
    localStorage.setItem(STAFF_OFFLINE_PASS_KEY, JSON.stringify({
      v: 2,
      binding: token.split('.')[2],
      profile: adminProfile,
    }));
    expect(loadStaffOfflinePass(token, morningEt)).toBeNull();
  });
});

describe('adminOfflineCore schedule cache, quote notes, hard blocks, and logout wipe', () => {
  const now = Date.parse('2026-12-02T15:00:00Z'); // 10:00 AM ET Dec 2
  const [today, tomorrow] = allowedOfflineScheduleDates(now);

  it('caches ONLY today and tomorrow stops + per-stop gate codes, scoped by tech role, with 24h expiry', () => {
    expect(today).toBe('2026-12-02');
    expect(tomorrow).toBe('2026-12-03');

    const scheduleData = {
      date: today,
      services: [
        {
          id: 'svc-1',
          technicianId: 'tech-1',
          customerName: 'Stop One',
          status: 'pending',
          propertyAlerts: [
            {
              type: 'gate',
              text: 'Gate: #1234 (neighborhood)',
              neighborhoodEntryId: 'ng-1',
              neighborhoodEntryCode: '#1234',
              neighborhoodLastWorkedAt: '2026-12-31T15:00:00.000Z',
              reportedWrong: false,
            },
          ],
        },
        {
          id: 'svc-2',
          technicianId: 'tech-2',
          customerName: 'Other Tech Stop',
          status: 'pending',
          propertyAlerts: [{ type: 'gate', text: 'Gate: #9999' }],
        },
      ],
      techSummary: [
        {
          id: 'tech-1',
          name: 'Tech One',
          services: [{
            id: 'svc-1',
            technicianId: 'tech-1',
            propertyAlerts: [{ type: 'gate', text: 'Gate: #1234 (neighborhood)' }],
          }],
        },
        {
          id: 'tech-2',
          name: 'Tech Two',
          services: [{ id: 'svc-2', technicianId: 'tech-2', propertyAlerts: [{ type: 'gate', text: 'Gate: #9999' }] }],
        },
      ],
      allGateCodesDirectory: [{ address: 'Unrelated Street', code: '#0000' }],
    };

    // Out-of-window date is rejected (never caches historical or far-future stops).
    expect(saveOfflineScheduleSnapshot({
      staffId: 'tech-1',
      role: 'technician',
      date: '2026-12-05',
      scheduleData,
      now,
    })).toBe(false);

    // Technician snapshot keeps ONLY tech-1's own stops and drops unrelated directory payloads.
    expect(saveOfflineScheduleSnapshot({
      staffId: 'tech-1',
      role: 'technician',
      date: today,
      scheduleData,
      now,
    })).toBe(true);

    const rawStored = localStorage.getItem(ADMIN_OFFLINE_SCHEDULE_CACHE_KEY);
    expect(rawStored).toContain('#1234');
    expect(rawStored).not.toContain('#9999');
    expect(rawStored).not.toContain('Unrelated Street');

    const loaded = loadOfflineScheduleSnapshot({ staffId: 'tech-1', role: 'technician', date: today, now: now + 60_000 });
    expect(loaded.data.services).toHaveLength(1);
    const accessLines = accessLinesOf(loaded.data.services[0]);
    expect(accessLines).toHaveLength(1);
    expect(accessLines[0]).toMatchObject({ label: 'Gate', value: '#1234', neighborhood: true, entryId: 'ng-1', lastWorkedAt: '2026-12-31T15:00:00.000Z' });

    // Another staff user cannot read tech-1's cache.
    expect(loadOfflineScheduleSnapshot({ staffId: 'tech-2', role: 'technician', date: today, now })).toBeNull();

    // Expired past 24h returns null.
    expect(loadOfflineScheduleSnapshot({
      staffId: 'tech-1',
      role: 'technician',
      date: today,
      now: now + OFFLINE_SCHEDULE_MAX_AGE_MS + 1000,
    })).toBeNull();
  });

  it('stores capture-only offline New Quote notes with zero price math and clears everything on clearStaffDeviceData()', () => {
    const saved = saveOfflineQuoteNote('admin-1', {
      customerName: 'Offline Lead',
      customerPhone: '941-555-0100',
      address: '100 Pine Rd, Bradenton, FL 34203',
      servicesWanted: ['General Pest', 'Lawn Care'],
      notes: 'Ants near lanai, call when back online',
      monthlyTotal: 99,
      grandTotal: 1188,
    }, now);

    expect(saved.pricingStatus).toBe('needs_online_pricing');
    expect(saved).not.toHaveProperty('monthlyTotal');
    expect(saved).not.toHaveProperty('grandTotal');
    expect(listOfflineQuoteNotes('admin-1')).toHaveLength(1);
    expect(localStorage.getItem(`${ADMIN_OFFLINE_QUOTE_NOTES_PREFIX}admin-1`)).toContain('Offline Lead');

    saveOfflineScheduleSnapshot({
      staffId: 'admin-1',
      role: 'admin',
      date: etDateString(now),
      scheduleData: { date: today, services: [{ id: 's-1', gateCode: '#4321' }], techSummary: [] },
      now,
    });

    clearStaffDeviceData();
    expect(localStorage.getItem(ADMIN_OFFLINE_SCHEDULE_CACHE_KEY)).toBeNull();
    expect(localStorage.getItem(`${ADMIN_OFFLINE_QUOTE_NOTES_PREFIX}admin-1`)).toBeNull();

    // removeOfflineQuoteNote removes one note cleanly.
    const a = saveOfflineQuoteNote('admin-1', { customerName: 'A' }, now);
    const b = saveOfflineQuoteNote('admin-1', { customerName: 'B' }, now + 1);
    expect(removeOfflineQuoteNote('admin-1', a.id).map((n) => n.id)).toEqual([b.id]);
  });

  it('provides explicit offline block messages for SMS, En Route, quote send, invoice send, and card charges', () => {
    expect(offlineBlockMessage('sms')).toBe('No signal. The text was not sent.');
    expect(offlineBlockMessage('en_route')).toBe('En route was not sent.');
    expect(offlineBlockMessage('quote_send')).toMatch(/Offline.*quote/i);
    expect(offlineBlockMessage('charge')).toMatch(/Offline.*card|Tap to Pay/i);
    expect(offlineBlockMessage('invoice_send')).toMatch(/Offline.*invoice/i);
  });
});

it('says when a copy was saved, and names the day when it was not today', () => {
  vi.useFakeTimers({ now: new Date('2026-12-25T15:00:00Z') });
  try {
    expect(formatOfflineSnapshotTime(new Date('2026-12-25T13:05:00Z').getTime())).toBe('8:05 AM');
    // Friday in UTC, Thursday evening here.
    expect(formatOfflineSnapshotTime(new Date('2026-12-25T01:12:00Z').getTime())).toBe('Thu 8:12 PM');
    expect(formatOfflineSnapshotTime(null)).toBe('');
  } finally { vi.useRealTimers(); }
});
