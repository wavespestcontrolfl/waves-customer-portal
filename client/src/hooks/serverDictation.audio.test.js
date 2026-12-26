// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  captureTelemetryHeaders,
  classifyAudioRoute,
} from './serverDictation';
import { createAudioRecorder, requestMicStream } from './clipRecorder';

afterEach(() => {
  vi.restoreAllMocks();
});

function stubGetUserMedia(getUserMedia) {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  return getUserMedia;
}

const micError = (name) => Object.assign(new Error(name), { name });

describe('serverDictation audio capture helpers', () => {
  test('requestMicStream with no constraints asks for plain browser-default audio', async () => {
    const fakeStream = { getTracks: () => [] };
    const getUserMedia = stubGetUserMedia(vi.fn().mockResolvedValue(fakeStream));

    expect(await requestMicStream()).toBe(fakeStream);
    expect(getUserMedia.mock.calls).toEqual([[{ audio: true }]]);
  });

  test.each(['OverconstrainedError', 'TypeError'])(
    'requestMicStream passes explicit constraints and falls back to browser defaults on %s',
    async (name) => {
      const fakeStream = { getTracks: () => [] };
      const custom = { channelCount: 1, noiseSuppression: false };
      const getUserMedia = stubGetUserMedia(
        vi.fn().mockRejectedValueOnce(micError(name)).mockResolvedValueOnce(fakeStream),
      );

      expect(await requestMicStream(custom)).toBe(fakeStream);
      expect(getUserMedia.mock.calls).toEqual([[{ audio: custom }], [{ audio: true }]]);
    },
  );

  test.each([undefined, { noiseSuppression: true }])(
    'requestMicStream does NOT swallow a permission denial (constraints: %o)',
    async (constraints) => {
      const getUserMedia = stubGetUserMedia(vi.fn().mockRejectedValue(micError('NotAllowedError')));

      await expect(requestMicStream(constraints)).rejects.toThrow('NotAllowedError');
      expect(getUserMedia).toHaveBeenCalledTimes(1);
    },
  );

  test('createAudioRecorder leaves the bitrate to the browser', () => {
    const calls = [];
    window.MediaRecorder = class {
      constructor(_stream, opts) { calls.push(opts); }
    };

    createAudioRecorder({}, 'audio/webm;codecs=opus');
    createAudioRecorder({}, undefined);
    expect(calls).toEqual([{ mimeType: 'audio/webm;codecs=opus' }, undefined]);
  });

  test('createAudioRecorder drops its options when the browser rejects the container', () => {
    const calls = [];
    window.MediaRecorder = class {
      constructor(_stream, opts) {
        calls.push(opts);
        if (opts) throw new Error('unsupported container');
      }
    };

    createAudioRecorder({}, 'audio/mp4');
    expect(calls).toEqual([{ mimeType: 'audio/mp4' }, undefined]);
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
