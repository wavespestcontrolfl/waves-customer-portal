// @vitest-environment jsdom
// The customer Messages page & Waves Chat sheet (owner 2026-12-03):
// past portal threads remain readable and mark read cleanly, while the new
// in-portal compose box is replaced with direct Text Waves / Call / Email
// (with explicit desktop/iPad and Canadian snowbird fallback).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/api', () => ({
  default: {
    getPortalMessages: vi.fn(),
    getPortalMessagesUnread: vi.fn(),
    sendPortalMessage: vi.fn(),
    markPortalMessagesRead: vi.fn(),
  },
}));

import api from '../../utils/api';
import PortalMessages, { PortalChat, makeRequestId, usePortalMessagesGate } from './PortalMessages';

const thread = [
  { id: 'm1', from: 'you', body: 'Do you spray the pool cage?', createdAt: '2026-11-03T15:30:00.000Z' },
  { id: 'm2', from: 'waves', body: 'Yes.\nEvery visit.', createdAt: '2026-11-03T16:05:00.000Z' },
];

const setVisibility = (state) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
};

beforeEach(() => {
  vi.clearAllMocks();
  setVisibility('visible');
  api.getPortalMessages.mockResolvedValue({ messages: thread, hasMore: false, unread: 1 });
  api.markPortalMessagesRead.mockResolvedValue({ unread: 0 });
});
afterEach(() => {
  cleanup();
  setVisibility('visible');
});

describe('PortalMessages thread', () => {
  it('labels the Waves AI answer "Waves AI" and keeps the office bubble "Waves"', async () => {
    api.getPortalMessages.mockResolvedValue({
      messages: [
        ...thread,
        { id: 'm3', from: 'waves', ai: true, body: 'Thanks for your message. A member of our team will answer here after 8 AM.', createdAt: '2026-11-04T03:00:00.000Z' },
      ],
      hasMore: false,
      unread: 1,
    });
    render(<PortalMessages />);
    expect(await screen.findByText('Waves AI')).toBeInTheDocument();
    expect(screen.getAllByText('Waves')).toHaveLength(1);
    expect(screen.queryByText('Waves Pest Control')).toBeNull();
    await waitFor(() => expect(api.markPortalMessagesRead).toHaveBeenCalledWith('m3'));
  });

  it('shows past thread history, hides compose box, and renders SMS + Call + Email fallback', async () => {
    render(<PortalMessages />);
    expect(await screen.findByText('Do you spray the pool cage?')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Messages' })).toBeInTheDocument();
    expect(screen.getByText('You')).toBeInTheDocument();
    expect(screen.getByText('Waves')).toBeInTheDocument();
    expect(screen.queryByText('Waves Pest Control')).toBeNull();
    expect(screen.getByText('Nov 3, 10:30 AM')).toBeInTheDocument();
    expect(screen.getByText('Nov 3, 11:05 AM')).toBeInTheDocument();
    const answer = screen.getByText((_, el) => el.textContent === 'Yes.\nEvery visit.' && el.children.length === 0);
    expect(answer).toHaveStyle({ whiteSpace: 'pre-wrap' });
    expect(screen.queryByText('Show earlier messages')).toBeNull();

    // Compose box is hidden (owner 2026-12-03); direct SMS + phone + email shown.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('link', { name: 'Text Waves' })).toHaveAttribute('href', 'sms:+19412975749');
    expect(screen.getByRole('link', { name: 'Call (941) 297-5749' })).toHaveAttribute('href', 'tel:+19412975749');
    expect(screen.getByRole('link', { name: 'Email Us' })).toHaveAttribute('href', 'mailto:contact@wavespestcontrol.com');
    expect(screen.getByText(/Canada/i)).toBeInTheDocument();
  });

  it('shows the empty state and SMS/Call/Email redirect when there are no past messages', async () => {
    api.getPortalMessages.mockResolvedValue({ messages: [], hasMore: false, unread: 0 });
    render(<PortalMessages />);
    expect(await screen.findByText(/No past portal messages on file/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('link', { name: 'Text Waves' })).toHaveAttribute('href', 'sms:+19412975749');
    expect(api.markPortalMessagesRead).not.toHaveBeenCalled();
  });

  it('keeps past photos readable in the thread', async () => {
    api.getPortalMessages.mockResolvedValue({
      messages: [
        { id: 'm-photo', from: 'you', body: '', createdAt: '2026-11-03T17:00:00.000Z', photos: [{ url: 'https://bucket.example/p1' }] },
      ],
      hasMore: false,
      unread: 0,
    });
    render(<PortalMessages />);
    const img = await screen.findByAltText('Photo 1 you sent');
    expect(img).toHaveAttribute('src', 'https://bucket.example/p1');
  });

  it('prepends earlier messages from before the oldest one', async () => {
    api.getPortalMessages.mockResolvedValueOnce({ messages: thread, hasMore: true, unread: 0 });
    api.getPortalMessages.mockResolvedValueOnce({
      messages: [{ id: 'm0', from: 'waves', body: 'Welcome to Waves.', createdAt: '2026-11-01T14:00:00.000Z' }],
      hasMore: false,
      unread: 0,
    });
    render(<PortalMessages />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show earlier messages' }));
    expect(await screen.findByText('Welcome to Waves.')).toBeInTheDocument();
    expect(api.getPortalMessages).toHaveBeenLastCalledWith('2026-11-03T15:30:00.000Z');
    const log = screen.getByRole('log');
    const bodies = within(log).getAllByText(/Welcome to Waves\.|Do you spray|Every visit/).map((el) => el.textContent);
    expect(bodies[0]).toBe('Welcome to Waves.');
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  });

  it('a refresh with more than one page of new messages shows the newest page and keeps the rest reachable', async () => {
    render(<PortalMessages />);
    await screen.findByText('Do you spray the pool cage?');
    const page = Array.from({ length: 50 }, (_, i) => ({
      id: `n${i}`, from: 'waves', body: `Note ${i}`, createdAt: new Date(Date.UTC(2026, 10, 4, 12, i)).toISOString(),
    }));
    api.getPortalMessages.mockResolvedValueOnce({ messages: page, hasMore: true, unread: 50 });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(await screen.findByText('Note 49')).toBeInTheDocument();
    expect(screen.queryByText('Do you spray the pool cage?')).toBeNull();
    api.getPortalMessages.mockResolvedValueOnce({ messages: thread, hasMore: false, unread: 0 });
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }));
    expect(await screen.findByText('Do you spray the pool cage?')).toBeInTheDocument();
    expect(api.getPortalMessages).toHaveBeenLastCalledWith(page[0].createdAt);
  });

  it('drops an earlier page that answers after a refresh replaced the thread', async () => {
    api.getPortalMessages.mockResolvedValueOnce({ messages: thread, hasMore: true, unread: 0 });
    render(<PortalMessages />);
    await screen.findByText('Do you spray the pool cage?');
    let earlier;
    api.getPortalMessages.mockImplementationOnce(() => new Promise((resolve) => { earlier = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }));
    const page = Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, from: 'waves', body: `Later ${i}`, createdAt: new Date(Date.UTC(2026, 10, 5, 12, i)).toISOString() }));
    api.getPortalMessages.mockResolvedValueOnce({ messages: page, hasMore: true, unread: 50 });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(await screen.findByText('Later 49')).toBeInTheDocument();
    await act(async () => { earlier({ messages: [{ id: 'm0', from: 'waves', body: 'Welcome to Waves.', createdAt: '2026-11-01T14:00:00.000Z' }], hasMore: false }); });
    expect(screen.queryByText('Welcome to Waves.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show earlier messages' })).toBeInTheDocument();
  });

  it('runs one refresh at a time: a second one does not start while the first is out', async () => {
    render(<PortalMessages />);
    await screen.findByText('Do you spray the pool cage?');
    let answer;
    api.getPortalMessages.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(api.getPortalMessages).toHaveBeenCalledTimes(2);
    await act(async () => { answer({ messages: thread, hasMore: false, unread: 0 }); });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(api.getPortalMessages).toHaveBeenCalledTimes(3));
  });

  it('a refresh that reaches back to the thread joins it', async () => {
    render(<PortalMessages />);
    await screen.findByText('Do you spray the pool cage?');
    const newer = { id: 'm3', from: 'waves', body: 'Friday works.', createdAt: '2026-11-04T12:00:00.000Z' };
    api.getPortalMessages.mockResolvedValueOnce({ messages: [thread[1], newer], hasMore: true, unread: 1 });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(await screen.findByText('Friday works.')).toBeInTheDocument();
    expect(screen.getByText('Do you spray the pool cage?')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  });

  it('shows Try again AND direct Text/Call/Email links when the thread cannot load, and loads it on retry', async () => {
    api.getPortalMessages.mockRejectedValueOnce(new Error('offline'));
    render(<PortalMessages />);
    expect(await screen.findByText('Messages couldn’t be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Text Waves' })).toHaveAttribute('href', 'sms:+19412975749');
    expect(screen.getByRole('link', { name: 'Call (941) 297-5749' })).toHaveAttribute('href', 'tel:+19412975749');
    expect(screen.getByRole('link', { name: 'Email Us' })).toHaveAttribute('href', 'mailto:contact@wavespestcontrol.com');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Do you spray the pool cage?')).toBeInTheDocument();
  });
});

describe('PortalChat SMS redirect sheet', () => {
  it('keeps past messages readable and replaces the chat compose box with Text Waves + fallbacks', async () => {
    render(<PortalChat firstName="Pat" />);
    expect(await screen.findByText('Do you spray the pool cage?')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('link', { name: 'Text Waves' })).toHaveAttribute('href', 'sms:+19412975749');
    expect(screen.getByRole('link', { name: 'Call (941) 297-5749' })).toHaveAttribute('href', 'tel:+19412975749');
    expect(screen.getByRole('link', { name: 'Email Us' })).toHaveAttribute('href', 'mailto:contact@wavespestcontrol.com');
  });
});

describe('PortalMessages read marker', () => {
  it('marks read through the newest Waves message once and reports the unread count', async () => {
    const onUnread = vi.fn();
    render(<PortalMessages onUnread={onUnread} />);
    await waitFor(() => expect(onUnread).toHaveBeenCalledWith(0));
    expect(api.markPortalMessagesRead).toHaveBeenCalledTimes(1);
    expect(api.markPortalMessagesRead).toHaveBeenCalledWith('m2');
  });

  it('marks a newer answer that came while a mark was out, once that mark finishes', async () => {
    let finish;
    api.markPortalMessagesRead.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<PortalMessages />);
    await waitFor(() => expect(api.markPortalMessagesRead).toHaveBeenCalledWith('m2'));
    const newer = { id: 'm5', from: 'waves', body: 'We can come at 9.', createdAt: '2026-11-03T18:00:00.000Z' };
    api.getPortalMessages.mockResolvedValue({ messages: [...thread, newer], hasMore: false, unread: 2 });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await screen.findByText('We can come at 9.');
    expect(api.markPortalMessagesRead).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ unread: 1 }); });
    await waitFor(() => expect(api.markPortalMessagesRead).toHaveBeenLastCalledWith('m5'));
    expect(api.markPortalMessagesRead).toHaveBeenCalledTimes(2);
  });

  it('tries a failed mark again on the next refresh tick while the page stays open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      api.markPortalMessagesRead.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      render(<PortalMessages />);
      await waitFor(() => expect(api.markPortalMessagesRead).toHaveBeenCalledTimes(1));
      await act(async () => { vi.advanceTimersByTime(60 * 1000); });
      await waitFor(() => expect(api.markPortalMessagesRead).toHaveBeenCalledTimes(2));
      expect(api.markPortalMessagesRead).toHaveBeenLastCalledWith('m2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a read that finishes after the customer left Messages', async () => {
    let finish;
    api.markPortalMessagesRead.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const onUnread = vi.fn();
    const { unmount } = render(<PortalMessages onUnread={onUnread} />);
    await waitFor(() => expect(api.markPortalMessagesRead).toHaveBeenCalledWith('m2'));
    unmount();
    await act(async () => { finish({ unread: 0 }); });
    expect(onUnread).toHaveBeenCalledWith(0);
  });

  it('waits while the page is hidden and marks when it comes back', async () => {
    setVisibility('hidden');
    render(<PortalMessages />);
    await screen.findByText('Do you spray the pool cage?');
    expect(api.markPortalMessagesRead).not.toHaveBeenCalled();
    setVisibility('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(api.markPortalMessagesRead).toHaveBeenCalledWith('m2'));
  });
});

describe('makeRequestId', () => {
  it('falls back to a v4 UUID when crypto.randomUUID is missing', () => {
    const original = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: undefined });
    try {
      expect(makeRequestId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: original });
    }
  });
});

describe('usePortalMessagesGate', () => {
  it('never probes when told not to', async () => {
    const { result } = renderHook(() => usePortalMessagesGate(false, 'a'));
    act(() => { result.current.probe('dashboard'); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.getPortalMessagesUnread).not.toHaveBeenCalled();
    expect(result.current.enabled).toBe(false);
  });

  it('turns on with the count for a 200, and stays off for good after a 404', async () => {
    api.getPortalMessagesUnread.mockResolvedValueOnce({ count: 2 });
    const on = renderHook(() => usePortalMessagesGate(true, 'a'));
    act(() => { on.result.current.probe('dashboard'); });
    await waitFor(() => expect(on.result.current).toMatchObject({ enabled: true, unread: 2 }));

    api.getPortalMessagesUnread.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 404 }));
    const off = renderHook(() => usePortalMessagesGate(true, 'b'));
    act(() => { off.result.current.probe('dashboard'); });
    await waitFor(() => expect(off.result.current.off).toBe(true));
    const calls = api.getPortalMessagesUnread.mock.calls.length;
    act(() => { off.result.current.probe('plan'); });
    expect(api.getPortalMessagesUnread.mock.calls.length).toBe(calls);
  });

  it('a probe that asked before a read cannot put the count back once the customer leaves Messages', async () => {
    let answer;
    api.getPortalMessagesUnread.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => usePortalMessagesGate(true, 'a'));
    act(() => { result.current.probe('messages'); });
    await waitFor(() => expect(api.getPortalMessagesUnread).toHaveBeenCalledTimes(1));
    api.getPortalMessagesUnread.mockResolvedValueOnce({ count: 0 });
    act(() => { result.current.setUnread(0); result.current.probe('dashboard'); });
    await waitFor(() => expect(result.current.enabled).toBe(true));
    await act(async () => { answer({ count: 3 }); });
    expect(result.current.unread).toBe(0);
  });

  it('drops a read result from an earlier session', async () => {
    api.getPortalMessagesUnread.mockResolvedValue({ count: 2 });
    const { result, rerender } = renderHook(({ key }) => usePortalMessagesGate(true, key), { initialProps: { key: 'a' } });
    const earlier = result.current.setUnread;
    rerender({ key: 'b' });
    act(() => { result.current.probe('dashboard'); });
    await waitFor(() => expect(result.current.unread).toBe(2));
    act(() => { earlier(0); });
    expect(result.current.unread).toBe(2);
  });

  it('does not put a count back while the customer is on the Messages tab', async () => {
    api.getPortalMessagesUnread.mockResolvedValue({ count: 3 });
    const { result } = renderHook(() => usePortalMessagesGate(true, 'a'));
    act(() => { result.current.probe('dashboard'); });
    await waitFor(() => expect(result.current.unread).toBe(3));
    act(() => { result.current.setUnread(0); result.current.probe('messages'); });
    await waitFor(() => expect(api.getPortalMessagesUnread).toHaveBeenCalledTimes(2));
    expect(result.current.unread).toBe(0);
  });
});
