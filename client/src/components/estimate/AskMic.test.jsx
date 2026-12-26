// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { EstimateAskBar } from '../../pages/EstimateViewPage';

const stopTrack = vi.fn();
let getUserMedia;
class FakeRecorder {
  static isTypeSupported() { return true; }
  constructor(stream, options) { this.mimeType = options?.mimeType || ''; this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() {
    if (this.state !== 'recording') return;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['pcm'], { type: this.mimeType }) });
    this.onstop?.();
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let voice;
beforeEach(() => {
  voice = () => json({ text: 'Do you treat for ants?' });
  getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }], getAudioTracks: () => [] }));
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).endsWith('/ask-voice') ? voice() : json({ answer: 'Yes, ants are covered.' }))));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); stopTrack.mockClear(); });

const mic = () => screen.queryByRole('button', { name: 'Say your question' });
const box = () => screen.getByLabelText('Ask Waves about this estimate');
const show = (props = {}) => render(<EstimateAskBar token="test-token" askToken="ask-token" askVoice {...props} />);
const calls = (end) => fetch.mock.calls.filter(([url]) => String(url).endsWith(end));

describe('the mic on an estimate', () => {
  it('asks the spoken question and leaves the words in the box', async () => {
    show();
    fireEvent.click(mic());
    fireEvent.click(await screen.findByRole('button', { name: 'Done talking' }));
    expect(await screen.findByText('Yes, ants are covered.')).toBeInTheDocument();
    expect(box()).toHaveValue('Do you treat for ants?');
    expect(JSON.parse(calls('/ask')[0][1].body).question).toBe('Do you treat for ants?');
    expect(calls('/ask-voice')[0][1].headers['X-Estimate-Ask-Token']).toBe('ask-token');
    expect(stopTrack).toHaveBeenCalled();
  });

  it('sends nothing when cancelled, and turns the microphone off', async () => {
    show();
    fireEvent.click(mic());
    await screen.findByRole('button', { name: 'Done talking' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mic()).toBeInTheDocument();
    expect(stopTrack).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('turns the microphone off when the page goes away before it opened', async () => {
    let open;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => { open = resolve; }));
    const { unmount } = show();
    fireEvent.click(mic());
    unmount();
    await act(async () => { open({ getTracks: () => [{ stop: stopTrack }] }); });
    expect(stopTrack).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops by itself after 30 seconds and asks', async () => {
    vi.useFakeTimers();
    show();
    await act(async () => { fireEvent.click(mic()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 1000); });
    vi.useRealTimers();
    await waitFor(() => expect(calls('/ask')).toHaveLength(1));
  });

  it('says what to do when the microphone is refused or the day is used up', async () => {
    getUserMedia.mockRejectedValueOnce(new Error('NotAllowedError'));
    show();
    fireEvent.click(mic());
    expect(await screen.findByText(/Your microphone is off for this page/)).toBeInTheDocument();
    voice = () => json({ error: 'Talking is not available right now. Type your question instead.' }, 429);
    fireEvent.click(mic());
    fireEvent.click(await screen.findByRole('button', { name: 'Done talking' }));
    expect(await screen.findByText('Talking is not available right now. Type your question instead.')).toBeInTheDocument();
    expect(calls('/ask')).toHaveLength(0);
  });

  it('is not there when the server did not offer it or the browser cannot record', () => {
    show({ askVoice: false });
    expect(mic()).not.toBeInTheDocument();
    cleanup();
    vi.stubGlobal('MediaRecorder', undefined);
    show();
    expect(mic()).not.toBeInTheDocument();
  });
});
