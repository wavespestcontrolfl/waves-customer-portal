// @vitest-environment jsdom
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import {
  checkGlassesCapability,
  getGlassesStatus,
  captureGlassesPhoto,
  setGlassesInCase,
  subscribeGlassesEvents,
  flushGlassesOfflineQueue,
} from './wavesAdminGlasses';

describe('wavesAdminGlasses native bridge', () => {
  const posted = [];

  beforeEach(() => {
    posted.length = 0;
    window.webkit = {
      messageHandlers: {
        wavesAdmin: {
          postMessage: (msg) => {
            posted.push(msg);
            setTimeout(() => {
              if (msg.type === 'capabilities') {
                window.dispatchEvent(new CustomEvent('wavesadmin:capabilities', {
                  detail: { requestId: msg.requestId, capabilities: ['handoffOpen', 'glasses'] },
                }));
              } else if (msg.type === 'glassesStatus') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', connected: true, batteryPercent: 0 },
                }));
              } else if (msg.type === 'glassesSetInCase') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', inTruckCase: msg.inCase },
                }));
              } else if (msg.type === 'glassesCapturePhoto') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', contentType: 'image/jpeg', dataBase64: 'AAAA' },
                }));
              } else if (msg.type === 'glassesQueueList') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', items: [{ id: 'q1', status: 'saved_local', kind: 'damage_shield' }] },
                }));
              } else if (msg.type === 'glassesQueueRead') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', item: { id: 'q1', kind: 'damage_shield' }, contentType: 'image/jpeg', dataBase64: 'BBBB' },
                }));
              } else if (msg.type === 'glassesQueueMarkStatus') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', item: { id: msg.id, status: msg.status } },
                }));
              }
            }, 0);
          },
        },
      },
    };
  });

  afterEach(() => {
    delete window.webkit;
  });

  test('detects glasses capability and preserves 0% battery status', async () => {
    await expect(checkGlassesCapability()).resolves.toBe(true);
    const st = await getGlassesStatus();
    expect(st.status).toBe('ok');
    expect(st.batteryPercent).toBe(0);
  });

  test('sends queueKind on capture and toggles inTruckCase', async () => {
    const cap = await captureGlassesPhoto({ queueKind: 'damage_shield', stopId: 'svc-1', note: 'Torn screen' });
    expect(cap.status).toBe('ok');
    expect(posted.find((m) => m.type === 'glassesCapturePhoto')).toMatchObject({
      queueKind: 'damage_shield',
      stopId: 'svc-1',
    });
    const inCase = await setGlassesInCase(true);
    expect(inCase.inTruckCase).toBe(true);
  });

  test('delivers push events without requestId and flushes offline queue', async () => {
    const events = [];
    const unsub = subscribeGlassesEvents((ev) => events.push(ev));
    window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
      detail: { event: 'healthAlert', kind: 'thermalHot', severity: 'critical', body: 'Cool down in AC' },
    }));
    unsub();
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('thermalHot');

    const uploaded = [];
    const res = await flushGlassesOfflineQueue(async (payload) => { uploaded.push(payload); });
    expect(res).toEqual({ uploaded: 1, failed: 0 });
    expect(uploaded[0].dataBase64).toBe('BBBB');
    expect(posted.some((m) => m.type === 'glassesQueueMarkStatus' && m.status === 'verified')).toBe(true);
  });
});
