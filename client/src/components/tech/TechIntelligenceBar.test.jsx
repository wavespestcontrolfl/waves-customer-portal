// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import TechIntelligenceBar from './TechIntelligenceBar';
import { reloadHoldNames } from '../../lib/reloadHolds';

vi.mock('../../utils/ibImages', () => ({
  MAX_ATTACHMENTS: 4,
  filesToImageParts: vi.fn(async (files) => ({
    parts: Array.from(files || []).map((f) => ({
      mediaType: 'image/jpeg',
      data: 'QUJD',
      name: f.name,
      previewUrl: 'data:image/jpeg;base64,QUJD',
    })),
  })),
}));

function ok(body) {
  return { ok: true, json: async () => body };
}

let queryResolvers;
let fetchMock;

async function mount() {
  render(<TechIntelligenceBar />);
  return screen.findByPlaceholderText('Ask anything...');
}

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'tech-token');
  queryResolvers = [];
  fetchMock = vi.fn((url) => {
    if (url.includes('/query')) return new Promise((resolve) => queryResolvers.push(resolve));
    if (url.includes('/quick-actions')) return Promise.resolve(ok({ actions: [] }));
    return Promise.resolve(ok({}));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('auto-growing composer', () => {
  // Owner-reported bug: the tech bar's prompt boxes were single-line
  // <input>s, so long typed or dictated text was clipped past the visible
  // edge. Follow-up to #5218, which gave the admin bar the same fix.
  it('renders the composer as a growable textarea, not a single-line input', async () => {
    const box = await mount();
    expect(box.tagName).toBe('TEXTAREA');
  });

  // jsdom has no layout: stub scrollHeight as 20px per line so the hook's
  // measurement is observable through the style it writes.
  const stubLineHeight = () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get() { return 20 * Math.max(1, String(this.value).split('\n').length); },
    });
    return () => {
      if (desc) Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', desc);
      else delete HTMLTextAreaElement.prototype.scrollHeight;
    };
  };

  it('grows with its text, caps at the mobile-friendly height, and shrinks after clearing', async () => {
    const restore = stubLineHeight();
    try {
      const box = await mount();
      fireEvent.change(box, { target: { value: 'a\nb\nc' } });
      expect(box.style.height).toBe('60px');
      expect(box.style.overflowY).toBe('hidden');
      // 12 lines * 20px = 240px, past the min(148, 40vh) cap (jsdom innerHeight
      // is 768, so 148 wins) — must clamp and scroll internally.
      fireEvent.change(box, { target: { value: Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n') } });
      expect(box.style.height).toBe('148px');
      expect(box.style.overflowY).toBe('auto');
      fireEvent.change(box, { target: { value: '' } });
      expect(box.style.height).toBe('20px');
    } finally { restore(); }
  });

  it('re-measures on a viewport resize or rotation that re-wraps the text without a render', async () => {
    let perLine = 20;
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get() { return perLine * Math.max(1, String(this.value).split('\n').length); },
    });
    try {
      const box = await mount();
      fireEvent.change(box, { target: { value: 'a\nb' } });
      expect(box.style.height).toBe('40px');
      perLine = 40; // narrower box: each line now wraps onto two
      act(() => { window.dispatchEvent(new Event('resize')); });
      expect(box.style.height).toBe('80px');
    } finally {
      if (desc) Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', desc);
      else delete HTMLTextAreaElement.prototype.scrollHeight;
    }
  });

  it('Enter (no Shift) submits the prompt', async () => {
    const box = await mount();
    fireEvent.change(box, { target: { value: "What's my next stop?" } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
  });

  it('Shift+Enter does not submit, leaving the multi-line draft in place', async () => {
    const box = await mount();
    fireEvent.change(box, { target: { value: 'Line one' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(queryResolvers).toHaveLength(0);
    expect(box).toHaveValue('Line one');
    // The textarea's own default behavior inserts the newline; simulate
    // that follow-on onChange the same way a real keystroke would.
    fireEvent.change(box, { target: { value: 'Line one\nLine two' } });
    expect(box).toHaveValue('Line one\nLine two');
    expect(queryResolvers).toHaveLength(0);
  });

  it('Enter during IME composition does not submit', async () => {
    const box = await mount();
    fireEvent.change(box, { target: { value: '日本語' } });
    // keyCode 229 is the IME-composition signal handleKeyDown checks
    // (nativeEvent.isComposing isn't reliably settable through jsdom's
    // fireEvent, but every browser also sends keyCode 229 for this key).
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    expect(queryResolvers).toHaveLength(0);
    expect(box).toHaveValue('日本語');
  });

  it('the follow-up box is also a growable textarea once a response lands', async () => {
    const box = await mount();
    fireEvent.change(box, { target: { value: "What's my next stop?" } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    await act(async () => { queryResolvers[0](ok({ response: 'Head to River Home next.', conversationHistory: [] })); });
    const followUp = await screen.findByPlaceholderText('Follow up...');
    expect(followUp.tagName).toBe('TEXTAREA');
  });
});

describe('answers', () => {
  async function askAndAnswer(response) {
    render(<MemoryRouter initialEntries={['/admin/today']}><TechIntelligenceBar /></MemoryRouter>);
    const box = await screen.findByPlaceholderText('Ask anything...');
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "What's my next stop?" } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    return () => act(async () => { queryResolvers[0](ok({ response, conversationHistory: [] })); });
  }

  it('links open records in the app and https pages in a new tab; other targets stay text', async () => {
    const answer = await askAndAnswer([
      'Next: [the fixture customer](/admin/customers?customerId=customer-a).',
      '- Read **[the label guide](https://example.invalid/label)**',
      '[run](javascript:alert(1))',
    ].join('\n'));
    await answer();
    expect(await screen.findByRole('link', { name: 'the fixture customer' })).toHaveAttribute('href', '/admin/customers?customerId=customer-a');
    const guide = screen.getByRole('link', { name: 'the label guide' });
    expect(guide).toHaveAttribute('target', '_blank');
    expect(guide.closest('strong')).not.toBeNull();
    expect(screen.queryByRole('link', { name: 'run' })).not.toBeInTheDocument();
    expect(screen.getByText(/\[run\]\(javascript:alert\(1\)\)/)).toBeInTheDocument();
  });

  it('text and controls are at least 14px', async () => {
    fetchMock.mockImplementation((url) => {
      if (url.includes('/query')) return new Promise((resolve) => queryResolvers.push(resolve));
      return Promise.resolve(ok({ actions: [{ id: 'route', label: "Today's Route", prompt: "What's my route today?" }] }));
    });
    // The list bullet is a decorative dot, not text.
    const small = () => [...document.querySelectorAll('[style]')]
      .filter(el => el.style.fontSize && parseFloat(el.style.fontSize) < 14 && el.textContent.trim() !== '●');
    const answer = await askAndAnswer('**Stop 2**\n- Gate code on file');
    expect(screen.getByText('...')).toBeInTheDocument();
    expect(small()).toEqual([]);
    await answer();
    fireEvent.change(await screen.findByPlaceholderText('Follow up...'), { target: { value: 'And after that?' } });
    expect(screen.getAllByRole('button', { name: 'Go' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: '✕' })).toBeInTheDocument();
    expect(small()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '✕' }));
    fireEvent.focus(screen.getByPlaceholderText('Ask anything...'));
    expect(await screen.findByText("Today's Route")).toBeInTheDocument();
    expect(small()).toEqual([]);
  });
});

describe('instant answers', () => {
  const KINDS = [
    { kind: 'next_stop', label: 'Next stop' },
    { kind: 'access_notes', label: 'Access notes' },
    { kind: 'last_treatment', label: 'Last treatment' },
  ];
  const urls = () => fetchMock.mock.calls.map(([url]) => String(url));

  function answersMock(onKind) {
    fetchMock.mockImplementation((url) => {
      if (url.includes('/quick-actions')) return Promise.resolve(ok({ actions: [{ id: 'route', label: "Today's Route", prompt: "What's my route today?" }] }));
      if (url.endsWith('/tech/answers')) return onKind ? Promise.resolve(ok({ kinds: KINDS })) : Promise.reject(new Error('HTTP 404'));
      if (url.includes('/tech/answers/')) return onKind(url);
      return Promise.resolve(ok({}));
    });
  }

  async function openBar() {
    const box = await mount();
    fireEvent.focus(box);
    return box;
  }

  it('shows no chips, and keeps the AI quick actions, when /tech/answers is dark (404)', async () => {
    answersMock(null);
    await openBar();
    expect(await screen.findByText("Today's Route")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next stop' })).not.toBeInTheDocument();
  });

  it('shows one chip per kind next to the quick actions when kinds come back', async () => {
    answersMock(() => Promise.resolve(ok({})));
    await openBar();
    for (const { label } of KINDS) expect(await screen.findByRole('button', { name: label })).toBeInTheDocument();
    expect(screen.getByText("Today's Route")).toBeInTheDocument();
  });

  it('a tap renders the answer card from /tech/answers/<kind> and never calls the AI query route', async () => {
    answersMock(() => Promise.resolve(ok({
      kind: 'next_stop', title: 'Next stop', visitId: 'v1',
      lines: ['Customer: Pat Sample', 'Address: 12 Example Way, Venice'],
    })));
    await openBar();
    fireEvent.click(await screen.findByRole('button', { name: 'Next stop' }));
    expect(await screen.findByText('Customer: Pat Sample')).toBeInTheDocument();
    expect(screen.getByText('Address: 12 Example Way, Venice')).toBeInTheDocument();
    expect(urls().some(u => u.endsWith('/tech/answers/next_stop'))).toBe(true);
    expect(urls().some(u => u.includes('/intelligence-bar/query'))).toBe(false);
    expect(queryResolvers).toHaveLength(0);
    // Close returns to the chips.
    fireEvent.click(screen.getByRole('button', { name: 'Close answer' }));
    expect(await screen.findByRole('button', { name: 'Access notes' })).toBeInTheDocument();
  });

  it('a failed answer shows a plain message, not a crash', async () => {
    answersMock(() => Promise.reject(new Error('HTTP 500')));
    await openBar();
    fireEvent.click(await screen.findByRole('button', { name: 'Last treatment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This answer could not be loaded');
  });
});

it('an unsent question holds the reload of an out-of-date tab until it is cleared or the bar unmounts', async () => {
  const box = await mount();
  expect(reloadHoldNames()).not.toContain('ask-draft');
  fireEvent.change(box, { target: { value: "What's my next stop?" } });
  expect(reloadHoldNames()).toContain('ask-draft');
  fireEvent.change(box, { target: { value: '' } });
  expect(reloadHoldNames()).not.toContain('ask-draft');
  fireEvent.change(box, { target: { value: "What's my next stop?" } });
  cleanup();
  expect(reloadHoldNames()).not.toContain('ask-draft');
});

describe('submit guard, epoch guard, and error-path draft retention (P2-9)', () => {
  it('ignores a rapid double Enter before React re-renders so only one /query fires', async () => {
    const box = await mount();
    fireEvent.change(box, { target: { value: 'Double tap test' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(queryResolvers).toHaveLength(1);
    await act(async () => { queryResolvers[0](ok({ response: 'Answered once.', conversationHistory: [] })); });
    expect(await screen.findByText('Answered once.')).toBeInTheDocument();
  });

  it('retains prompt and attached photos on network/server error and clears them on success', async () => {
    const box = await mount();
    const fileInput = document.querySelector('input[type="file"]');
    fireEvent.change(fileInput, { target: { files: [new File(['img'], 'lawn.jpg', { type: 'image/jpeg' })] } });
    expect(await screen.findByAltText('lawn.jpg')).toBeInTheDocument();
    fireEvent.change(box, { target: { value: 'Identify this turf issue' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(1));

    // Simulate LTE/503 failure.
    await act(async () => { queryResolvers[0]({ ok: false, status: 503, json: async () => ({ error: 'Network hiccup' }) }); });
    expect(await screen.findByText('Error: Network hiccup')).toBeInTheDocument();
    // Draft text and photo are preserved so the tech can retry.
    expect(box).toHaveValue('Identify this turf issue');
    expect(screen.getByAltText('lawn.jpg')).toBeInTheDocument();

    // Retry succeeds -> clears prompt and attachments.
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(2));
    await act(async () => { queryResolvers[1](ok({ response: 'Looks like chinch bugs.', conversationHistory: [] })); });
    expect(await screen.findByText('Looks like chinch bugs.')).toBeInTheDocument();
    expect(box).toHaveValue('');
    expect(screen.queryByAltText('lawn.jpg')).not.toBeInTheDocument();
  });

  it('Clear while a request is in flight resets loading and invalidates the late response', async () => {
    const box = await mount();
    fireEvent.change(box, { target: { value: 'Slow LTE question' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
    expect(screen.getByText('...')).toBeInTheDocument();

    // Tap Clear (✕) while the query is still in flight.
    fireEvent.click(screen.getByRole('button', { name: '✕' }));
    expect(screen.queryByText('...')).not.toBeInTheDocument();

    // Start a fresh question immediately after Clear; late first response must be dropped.
    fireEvent.change(box, { target: { value: 'Fresh question' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(2));

    await act(async () => { queryResolvers[0](ok({ response: 'Stale first answer', conversationHistory: [] })); });
    expect(screen.queryByText('Stale first answer')).not.toBeInTheDocument();
    expect(screen.getByText('...')).toBeInTheDocument();

    await act(async () => { queryResolvers[1](ok({ response: 'Current second answer', conversationHistory: [] })); });
    expect(await screen.findByText('Current second answer')).toBeInTheDocument();
  });
});
