// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
vi.mock('../../utils/admin-fetch', async (real) => ({ ...await real(), adminFetch: (...args) => mockFetch(...args) }));
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,MOCKQR' } }));
import { SavedView } from './FastCompleteParts';
import { TapPaidReviewCode } from './VisitReviewCode';
import { markPaidByTap } from '../../lib/tap-paid-visits';

let code; let texting;
beforeEach(() => {
  markPaidByTap('visit-1');
  code = { url: 'https://example.test/r/abc' };
  texting = false;
  mockFetch.mockReset().mockImplementation(async (path) => {
    if (path.includes('visit-review-code')) { if (code instanceof Error) throw code; return code; }
    if (path.endsWith('/setup')) return { enabled: texting };
    return { name: 'Taylor M.', cannotSend: 'Not sent. There is no mobile number on file.' };
  });
});
afterEach(cleanup);
const NAME = 'QR code: Scan to leave a Google review';
const show = (props) => render(<SavedView service={{ id: 'visit-1', address: '12 Heron Way' }} onCompleted={() => {}} {...props} />);
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 30); }); });

it('a visit not paid by Tap to Pay asks for no code; the tap brings it up', async () => {
  render(<SavedView service={{ id: 'visit-2' }} onCompleted={() => {}} />);
  await settle();
  expect(mockFetch).not.toHaveBeenCalled();
  expect(screen.queryByRole('img', { name: NAME })).not.toBeInTheDocument();
  act(() => markPaidByTap('visit-2'));
  expect(await screen.findByRole('img', { name: NAME })).toBeInTheDocument();
});

it('names no address, products, report or bill on a visit that went through; a warning still shows', async () => {
  show({ notice: 'Clear the saved copy.' });
  await settle();
  expect(screen.queryByText(/12 Heron Way/)).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Clear the saved copy.');
});

it('comes up by itself, and Next stop stays', async () => {
  show();
  expect(await screen.findByRole('img', { name: NAME })).toBeInTheDocument();
  expect(mockFetch).toHaveBeenCalledWith('/tech/visit-review-code/visit-1', { method: 'POST' });
  expect(screen.getByRole('button', { name: 'Next stop' })).toBeInTheDocument();
  await settle();
  expect(screen.queryByRole('button', { name: 'Text the link' })).not.toBeInTheDocument();
});

it.each([['no code', { url: null }], ['no answer', new Error('Failed to fetch')]])('%s: nothing shows, and the visit reads as saved', async (_label, answer) => {
  code = answer;
  show();
  await settle();
  expect(screen.queryByRole('img', { name: NAME })).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Next stop' })).toBeInTheDocument();
});

it('an assessment asks for no code', async () => {
  show({ reviewCode: false });
  await settle();
  expect(mockFetch).not.toHaveBeenCalled();
});

it('texting switched on: Text the link, and back to the code', async () => {
  texting = true;
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Text the link' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('no mobile number');
  fireEvent.click(screen.getByRole('button', { name: 'Show the code' }));
  expect(await screen.findByRole('img', { name: NAME })).toBeInTheDocument();
});

it('paid after the finish: the code opens by itself, and Close closes it', async () => {
  const onClose = vi.fn();
  render(<TapPaidReviewCode visit={{ id: 'visit-1' }} onClose={onClose} />);
  expect(await screen.findByRole('img', { name: NAME })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('Close clears the visit on the page behind it, which stays up; the next visit never shows the last one\'s code', async () => {
  const { container, rerender } = render(<TapPaidReviewCode visit={{ id: 'visit-1' }} onClose={() => {}} />);
  await screen.findByRole('img', { name: NAME });
  rerender(<TapPaidReviewCode visit={{ id: 'visit-cash' }} onClose={() => {}} />);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  rerender(<TapPaidReviewCode visit={{ id: 'visit-1' }} onClose={() => {}} />);
  await screen.findByRole('img', { name: NAME });
  rerender(<TapPaidReviewCode visit={null} onClose={() => {}} />);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(container).toBeEmptyDOMElement();
});

it.each([['no visit', null], ['paid another way', { id: 'visit-cash' }]])('no code opens: %s', async (_label, visit) => {
  const { container } = render(<TapPaidReviewCode visit={visit} onClose={() => {}} />);
  await settle();
  expect(container).toBeEmptyDOMElement();
  expect(mockFetch).not.toHaveBeenCalled();
});
