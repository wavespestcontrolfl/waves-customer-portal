// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  DICTATION_AUDIO_BPS,
  DICTATION_AUDIO_CONSTRAINTS,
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
});
