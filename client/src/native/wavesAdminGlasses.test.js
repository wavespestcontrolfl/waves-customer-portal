// @vitest-environment jsdom
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  checkGlassesCapability,
  getGlassesStatus,
  isGlassesMicAvailable,
  isGlassesMicReadySync,
  warmGlassesCapability,
  captureGlassesPhoto,
  startGlassesClip,
  setGlassesInCase,
  subscribeGlassesEvents,
  speakOnGlasses,
  consumePendingGlassesVoiceCommand,
  startNativeGlassesRecorder,
  startGlassesDictationSession,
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
                  detail: {
                    requestId: msg.requestId, status: 'ok', connected: true, batteryPercent: 0,
                    glassesMicReady: true, privateAudioSafe: true, movingAudioSilenced: false,
                  },
                }));
              } else if (msg.type === 'glassesSpeak') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', action: 'glassesSpeak' },
                }));
              } else if (msg.type === 'glassesStartVoice') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', action: 'glassesStartVoice' },
                }));
              } else if (msg.type === 'glassesStopVoice') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: {
                    requestId: msg.requestId, status: 'ok', action: 'glassesStopVoice',
                    contentType: 'audio/mp4', durationSeconds: 4, dataBase64: 'SGVsbG8=',
                  },
                }));
              } else if (msg.type === 'glassesConsumeVoiceCommand') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok', command: 'what_remains' },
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

  test('a failed recording releases the mic and reports the error once without uploading', async () => {
    const onMicError = vi.fn();
    const uploadClip = vi.fn();
    const slot = { cancelled: () => false, release: vi.fn() };
    const recorderRef = { current: null };
    const setListening = vi.fn();
    const started = await startGlassesDictationSession({
      clip: { token: 'sample' }, slot, clipMaxMs: 30000, readToken: () => 'sample',
      mountedRef: { current: true }, recorderRef, unguardRef: { current: null },
      setNativeRecording: vi.fn(), setListening, uploadClip, onMicError, doneStarting: vi.fn(),
      guardRecording: () => vi.fn(), stopOnLoginChange: () => vi.fn(), stopQuietly: vi.fn(),
    });
    expect(started).toBe(true);
    const detail = { event: 'voiceFinished', status: 'failed', message: 'Audio route changed' };
    window.dispatchEvent(new CustomEvent('wavesadmin:glasses', { detail }));
    window.dispatchEvent(new CustomEvent('wavesadmin:glasses', { detail }));
    expect(recorderRef.current).toBeNull();
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(setListening).toHaveBeenLastCalledWith(false);
    expect(uploadClip).not.toHaveBeenCalled();
    expect(onMicError).toHaveBeenCalledExactlyOnceWith('Dictation error: Audio route changed');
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

  test('routes speech with privateOnly flag, consumes pending command, and records via glasses HFP mic', async () => {
    const spoke = await speakOnGlasses('Next stop ready');
    expect(spoke.status).toBe('ok');
    expect(posted.find((m) => m.type === 'glassesSpeak')?.privateOnly).toBe(true);

    const pending = await consumePendingGlassesVoiceCommand();
    expect(pending.command).toBe('what_remains');

    let finishedBlob = null;
    let finishedSecs = 0;
    const rec = await startNativeGlassesRecorder({
      onComplete: (blob, secs) => { finishedBlob = blob; finishedSecs = secs; },
      onError: () => { throw new Error('Unexpected error'); },
    });
    expect(rec?.isNativeGlasses).toBe(true);
    expect(rec?.state).toBe('recording');
    rec.stop();
    await new Promise((r) => setTimeout(r, 20));
    expect(finishedBlob).toBeInstanceOf(Blob);
    expect(finishedBlob.type).toBe('audio/mp4');
    expect(finishedSecs).toBe(4);
  });

  test('aborts native glasses recording cleanly on route-change failure push event', async () => {
    let errMsg = '';
    const rec = await startNativeGlassesRecorder({
      onComplete: () => { throw new Error('Should not complete on route change'); },
      onError: (msg) => { errMsg = msg; },
    });
    expect(rec?.state).toBe('recording');
    window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
      detail: { event: 'voiceFinished', status: 'failed', message: 'Audio route changed while recording' },
    }));
    expect(rec.state).toBe('inactive');
    expect(errMsg).toContain('Audio route changed');
  });

  test('cancels failed/timed-out native voice startup before returning null for browser fallback', async () => {
    window.webkit.messageHandlers.wavesAdmin.postMessage = (msg) => {
      posted.push(msg);
      setTimeout(() => {
        if (msg.type === 'capabilities') {
          window.dispatchEvent(new CustomEvent('wavesadmin:capabilities', {
            detail: { requestId: msg.requestId, capabilities: ['handoffOpen', 'glasses'] },
          }));
        } else if (msg.type === 'glassesStatus') {
          window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
            detail: { requestId: msg.requestId, status: 'ok', connected: true, glassesMicReady: true },
          }));
        } else if (msg.type === 'glassesStartVoice') {
          window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
            detail: { requestId: msg.requestId, status: 'failed', message: 'Timed out' },
          }));
        } else if (msg.type === 'glassesStopVoice') {
          window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
            detail: { requestId: msg.requestId, status: 'ok' },
          }));
        }
      }, 0);
    };
    const rec = await startNativeGlassesRecorder({ onComplete: () => {}, onError: () => {} });
    expect(rec).toBeNull();
    expect(posted.some((m) => m.type === 'glassesStopVoice')).toBe(true);
    expect(isGlassesMicReadySync()).toBe(false);
  });

  test('WavesAdmin/1.10 without glasses capability never sends glassesStatus and stays false synchronously', async () => {
    window.webkit = {
      messageHandlers: {
        wavesAdmin: {
          postMessage: (msg) => {
            posted.push(msg);
            if (msg.type === 'capabilities') {
              setTimeout(() => {
                window.dispatchEvent(new CustomEvent('wavesadmin:capabilities', {
                  detail: { requestId: msg.requestId, capabilities: ['handoffOpen'] },
                }));
              }, 0);
            }
          },
        },
      },
    };
    expect(isGlassesMicReadySync()).toBe(false);
    await expect(isGlassesMicAvailable()).resolves.toBe(false);
    expect(isGlassesMicReadySync()).toBe(false);
    expect(posted.some((m) => m.type === 'glassesStatus')).toBe(false);
  });

  test('warmGlassesCapability tracks passive mic readiness, clears on disconnect, and refreshes when stale', async () => {
    expect(isGlassesMicReadySync()).toBe(false);
    warmGlassesCapability();
    await new Promise((r) => setTimeout(r, 20));
    expect(isGlassesMicReadySync()).toBe(true);

    // Simulate 6 minutes elapsing without a deviceState event: sync check returns false
    // without blocking and kicks off a background glassesStatus refresh for the next tap.
    const realNow = Date.now;
    const baseNow = realNow();
    Date.now = () => baseNow + 6 * 60 * 1000;
    try {
      const beforeCount = posted.filter((m) => m.type === 'glassesStatus').length;
      expect(isGlassesMicReadySync()).toBe(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(posted.filter((m) => m.type === 'glassesStatus').length).toBeGreaterThan(beforeCount);
      expect(isGlassesMicReadySync()).toBe(true);
    } finally {
      Date.now = realNow;
    }

    window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
      detail: { event: 'deviceState', connected: false, glassesMicReady: false },
    }));
    expect(isGlassesMicReadySync()).toBe(false);
  });
});
