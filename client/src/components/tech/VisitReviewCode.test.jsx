// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
vi.mock('../../utils/admin-fetch', async (real) => ({ ...await real(), adminFetch: (...args) => mockFetch(...args) }));
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,MOCKQR' } }));
import { SavedView } from './FastCompleteParts';
import { SentVisitCode } from './VisitReviewCode';

let code; let texting;
beforeEach(() => {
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
const show = (props) => render(<SavedView service={{ id: 'visit-1', address: '12 Heron Way' }} summary="Saved." onCompleted={() => {}} {...props} />);
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 30); }); });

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
  expect(screen.getByText('Saved.')).toBeInTheDocument();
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

it('after a one-tap finish the home screen offers the code; one tap shows it, Dismiss clears it', async () => {
  const onClose = vi.fn();
  render(<SentVisitCode visit={{ id: 'visit-1', customerName: 'Pat Rivera' }} onClose={onClose} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show Pat Rivera the review code' }));
  expect(await screen.findByRole('img', { name: NAME })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('img', { name: NAME })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('closed while writing a text, it opens on the code again, not on the staff screen', async () => {
  texting = true;
  render(<SentVisitCode visit={{ id: 'visit-1', customerName: 'Pat Rivera' }} onClose={() => {}} />);
  const line = await screen.findByRole('button', { name: 'Show Pat Rivera the review code' });
  fireEvent.click(line);
  fireEvent.click(await screen.findByRole('button', { name: 'Text the link' }));
  expect(await screen.findByRole('button', { name: 'Show the code' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(line);
  expect(await screen.findByRole('img', { name: NAME })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Show the code' })).not.toBeInTheDocument();
});

it.each([['no visit', null, 'https://example.test/r/abc'], ['no code', { id: 'visit-1' }, null]])('the home screen stays as it was: %s', async (_label, visit, url) => {
  code = { url };
  const { container } = render(<SentVisitCode visit={visit} onClose={() => {}} />);
  await settle();
  expect(container).toBeEmptyDOMElement();
});
