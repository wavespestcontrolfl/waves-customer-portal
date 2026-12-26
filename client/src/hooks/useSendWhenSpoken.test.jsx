// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import IntelligenceBarShell from '../components/admin/IntelligenceBarShell';
import GlobalCommandPalette from '../components/admin/GlobalCommandPalette';
import { forgetServerDictation } from './serverDictation';

// Speaking to a Waves AI box is asking (owner 2026-12-22): the real mic button, the real boxes, a fake recorder.
class FakeRecorder {
  static isTypeSupported() { return true; }
  constructor(stream, opts) { this.mimeType = opts?.mimeType || ''; this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['pcm'], { type: this.mimeType }) });
    this.onstop?.();
  }
}
const ok = (body) => ({ ok: true, json: async () => body });
let queryAnswer;
const queries = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/query')).map(([, options]) => JSON.parse(options.body));

beforeEach(() => {
  forgetServerDictation();
  localStorage.setItem('waves_admin_token', 'staff-jwt');
  window.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) } });
  vi.stubGlobal('scrollTo', vi.fn());
  queryAnswer = () => ok({ response: 'Fixture answer', conversationHistory: [] });
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    if (String(url).endsWith('/query')) return queryAnswer();
    if (String(url).endsWith('/availability')) return ok({ available: true });
    if (options?.method === 'POST') return ok({ text: 'What do I mix here' });
    return ok({ actions: [], tasks: [], threads: [], thread: null });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); delete window.MediaRecorder; });

// The mic is the first tap: nothing touches the box before it (owner 2026-12-26).
async function record(button) {
  const mic = await screen.findByRole('button', { name: 'Tap to talk' });
  await act(async () => { fireEvent.click(mic); });
  const end = await screen.findByRole('button', { name: button });
  await act(async () => { fireEvent.click(end); });
}

const boxes = [
  ['the stop panel', () => <MemoryRouter><IntelligenceBarShell context="dispatch" /></MemoryRouter>],
  ['Ask Waves', () => <MemoryRouter initialEntries={['/admin/customers']}><GlobalCommandPalette /></MemoryRouter>],
];

it.each(boxes)('%s sends spoken words once, marked as dictated', async (_name, box) => {
  render(box());
  await record('Finish dictation');
  expect(await screen.findByText('Fixture answer')).toBeInTheDocument();
  expect(queries()).toHaveLength(1);
  expect(queries()[0]).toMatchObject({ prompt: 'What do I mix here', dictation_used: true });
});

it.each(boxes)('%s sends nothing when the recording is cancelled', async (_name, box) => {
  render(box());
  await record('Cancel dictation');
  await screen.findByRole('button', { name: 'Tap to talk' });
  expect(queries()).toHaveLength(0);
});

it.each(boxes)('%s keeps the words after a failed send and does not send them again by itself', async (_name, box) => {
  queryAnswer = () => ({ ok: false, status: 503, json: async () => ({ error: 'Fixture outage' }) });
  render(box());
  await record('Finish dictation');
  expect(await screen.findByText(/Fixture outage/)).toBeInTheDocument();
  await waitFor(() => expect(screen.getByLabelText('Ask Waves AI')).toHaveValue('What do I mix here'));
  expect(queries()).toHaveLength(1);
});

it('typed words are not marked as dictated', async () => {
  render(boxes[0][1]());
  fireEvent.change(screen.getByLabelText('Ask Waves AI'), { target: { value: 'Typed question' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
  await screen.findByText('Fixture answer');
  expect(queries()[0].dictation_used).toBeUndefined();
});

it('a question spoken before the box is tapped continues the earlier conversation', async () => {
  const answer = fetch.getMockImplementation();
  fetch.mockImplementation((url, options) => (String(url).includes('/threads/latest')
    ? Promise.resolve(ok({ thread: { id: 'thread-1', lastSeq: 4, conversationHistory: [{ role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' }] } }))
    : answer(url, options)));
  render(boxes[1][1]());
  await record('Finish dictation');
  expect(await screen.findByText('Fixture answer')).toBeInTheDocument();
  expect(queries()).toHaveLength(1);
  expect(queries()[0]).toMatchObject({ prompt: 'What do I mix here', thread_id: 'thread-1', thread_seq: 4 });
});
