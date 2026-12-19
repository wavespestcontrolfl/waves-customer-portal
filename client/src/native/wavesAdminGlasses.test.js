// @vitest-environment jsdom
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import {
  checkGlassesCapability,
  getGlassesStatus,
  captureGlassesPhoto,
  startGlassesClip,
  setGlassesInCase,
  subscribeGlassesEvents,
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
              } else if (msg.type === 'glassesStartClip') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', action: 'clipStarted' },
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

  test('captures photos, starts 720p clips, and toggles inTruckCase', async () => {
    const cap = await captureGlassesPhoto();
    expect(cap.status).toBe('ok');
    expect(cap.dataBase64).toBe('AAAA');
    const started = await startGlassesClip({ maxSeconds: 20, resolution: 'high' });
    expect(started).toMatchObject({ status: 'ok', action: 'clipStarted' });
    const inCase = await setGlassesInCase(true);
    expect(inCase.inTruckCase).toBe(true);
  });

  test('delivers push events without requestId', () => {
    const events = [];
    const unsub = subscribeGlassesEvents((ev) => events.push(ev));
    window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
      detail: { event: 'healthAlert', kind: 'thermalHot', severity: 'critical', body: 'Cool down in AC' },
    }));
    unsub();
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('thermalHot');
  });
});
