// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  DICTATION_AUDIO_BPS,
  DICTATION_AUDIO_CONSTRAINTS,
  captureTelemetryHeaders,
  classifyAudioRoute,
  createAudioRecorder,
  requestMicStream,
} from './serverDictation';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('serverDictation compressed mono audio helpers', () => {
  test('requestMicStream asks for mono noise-suppressed capture and falls back cleanly on OverconstrainedError', async () => {
    const fakeStream = { getTracks: () => [] };
    const overconstrained = Object.assign(new Error('bad constraint'), { name: 'OverconstrainedError' });
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(overconstrained)
      .mockResolvedValueOnce(fakeStream);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });

    const stream = await requestMicStream();
    expect(stream).toBe(fakeStream);
    expect(getUserMedia).toHaveBeenNthCalledWith(1, DICTATION_AUDIO_CONSTRAINTS);
    expect(getUserMedia).toHaveBeenNthCalledWith(2, { audio: true });
  });

  test('requestMicStream does NOT swallow NotAllowedError permission denials', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    const getUserMedia = vi.fn().mockRejectedValueOnce(denied);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });

    await expect(requestMicStream()).rejects.toThrow('denied');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  test('createAudioRecorder passes 24 kbps audioBitsPerSecond and falls back cleanly if rejected', () => {
    const calls = [];
    class FakeRecorder {
      constructor(_stream, opts) {
        calls.push(opts);
        if (opts && 'audioBitsPerSecond' in opts) throw new Error('unsupported bps');
      }
    }
    window.MediaRecorder = FakeRecorder;

    createAudioRecorder({}, 'audio/webm;codecs=opus');
    expect(calls).toEqual([
      { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: DICTATION_AUDIO_BPS },
      { mimeType: 'audio/webm;codecs=opus' },
    ]);
  });

  test('classifyAudioRoute maps device labels to privacy-safe enums without leaking names', () => {
    expect(classifyAudioRoute("Adam's AirPods Pro")).toBe('bluetooth');
    expect(classifyAudioRoute('Hands-Free Bluetooth Headset')).toBe('bluetooth');
    expect(classifyAudioRoute('iPhone Built-in Microphone')).toBe('builtin');
    expect(classifyAudioRoute('MacBook Pro Microphone')).toBe('builtin');
    expect(classifyAudioRoute('USB Condenser')).toBe('other');
    expect(classifyAudioRoute('')).toBeNull();
  });

  test('captureTelemetryHeaders emits bounded ns/agc/route/peak/firstAudioMs headers and omits nulls', () => {
    expect(captureTelemetryHeaders({
      tapToStartMs: 120.4,
      sampleRate: 48000,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      audioRoute: 'builtin',
      peakLevel: 68.7,
      firstAudioMs: 245,
    })).toEqual({
      'X-Dictation-Tap-Start-Ms': '120',
      'X-Dictation-Sample-Rate': '48000',
      'X-Dictation-Audio-Ec': '1',
      'X-Dictation-Audio-Ns': '1',
      'X-Dictation-Audio-Agc': '0',
      'X-Dictation-Audio-Route': 'builtin',
      'X-Dictation-Peak-Level': '69',
      'X-Dictation-First-Audio-Ms': '245',
    });
    expect(captureTelemetryHeaders({
      audioRoute: "Adam's AirPods",
      peakLevel: null,
      firstAudioMs: null,
    })).toEqual({});
  });
});
