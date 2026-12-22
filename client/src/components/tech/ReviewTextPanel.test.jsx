// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
vi.mock('../../utils/admin-fetch', () => ({ adminFetch: (...args) => mockFetch(...args) }));
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,MOCKQR' } }));

import { FindReviewCustomer, ReviewTextCompose } from './ReviewTextPanel';
import TechWalkupQrDrawer from './TechWalkupQrDrawer';

const VISIT = '99999999-2222-3333-4444-555555555555';
const DRAFT = {
  name: 'Taylor M.', lastFour: '0142', greeting: "Hi Taylor, it's Jordan from Waves.", middle: 'Thanks for having us out.',
  closing: 'Mind dropping a quick review?', aiAvailable: true, lastAskedAt: null, lastAsked: null, cannotSend: null,
};
const refuse = (status, message) => Object.assign(new Error(message), { status });
let answers;
const sends = () => mockFetch.mock.calls.filter(([path]) => path.endsWith('/send'));

beforeEach(() => {
  answers = { setup: { enabled: true }, prepare: DRAFT, send: { sent: true }, customers: { customers: [] }, 'ai-options': { options: ['Glad we got those ants.', 'Hope the ants are gone.'] } };
  mockFetch.mockReset().mockImplementation(async (path) => {
    const answer = answers[path.split('?')[0].split('/').pop()];
    if (answer instanceof Error) throw answer;
    return answer;
  });
});
afterEach(cleanup);

describe('ReviewTextCompose', () => {
  it('sends the edited sentence with the number that was shown, once', async () => {
    render(<ReviewTextCompose visitId={VISIT} onShowCode={() => {}} />);
    expect(await screen.findByText(/number ending 0142/)).toBeInTheDocument();
    expect(screen.getAllByRole('textbox')).toHaveLength(1); // greeting, question and link cannot be edited
    fireEvent.change(screen.getByRole('textbox', { name: 'Your sentence' }), { target: { value: 'Thanks for today.' } });
    const button = screen.getByRole('button', { name: 'Send text' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText('Review link sent')).toBeInTheDocument();
    expect(sends()).toHaveLength(1);
    expect(JSON.parse(sends()[0][1].body)).toEqual({ visitId: VISIT, middle: 'Thanks for today.', lastFour: '0142', lastAskedAt: null });
    expect(screen.queryByRole('button', { name: 'Send text' })).not.toBeInTheDocument();
  });

  it('says why it cannot send, offers the code and has no send button', async () => {
    answers.prepare = { ...DRAFT, cannotSend: 'Not sent. This customer has turned off review texts.' };
    const onShowCode = vi.fn();
    render(<ReviewTextCompose visitId={VISIT} onShowCode={onShowCode} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('turned off review texts');
    expect(screen.queryByRole('button', { name: 'Send text' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show the code' }));
    expect(onShowCode).toHaveBeenCalled();
  });

  it('a wording refusal can be corrected and sent again', async () => {
    answers.send = refuse(422, 'Do not include dollar amounts.');
    render(<ReviewTextCompose visitId={VISIT} onShowCode={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send text' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('dollar amounts');
    answers.send = { sent: true };
    fireEvent.click(screen.getByRole('button', { name: 'Send text' }));
    expect(await screen.findByText('Review link sent')).toBeInTheDocument();
  });

  it.each([
    ['no answer', new Error('Failed to fetch'), /may have gone out/],
    ['a proxy error page', refuse(524, 'Request failed (524)'), /may have gone out/],
    ['a server fault', refuse(500, 'Internal server error'), /may have gone out/],
    ['a refusal', refuse(409, 'Not sent. A review text already went out December 22 at 2:14 PM.'), /already went out/],
    ['a text left waiting', { waiting: true, error: 'It is waiting and will be sent by itself.' }, /waiting/],
  ])('after %s the same screen cannot send again', async (_label, answer, words) => {
    answers.send = answer;
    render(<ReviewTextCompose visitId={VISIT} onShowCode={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send text' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(screen.queryByRole('button', { name: 'Send text' })).not.toBeInTheDocument();
    expect(screen.queryByText('Review link sent')).not.toBeInTheDocument();
  });

  it('Write with AI asks for this visit only and fills the sentence', async () => {
    render(<ReviewTextCompose visitId={VISIT} onShowCode={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Write with AI' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Your sentence' })).toHaveValue('Glad we got those ants.'));
    const [, options] = mockFetch.mock.calls.find(([path]) => path === '/tech/review-text/ai-options');
    expect(JSON.parse(options.body)).toEqual({ visitId: VISIT, cue: 'Thanks for having us out.' });
    fireEvent.click(screen.getByRole('button', { name: 'Try another' })); // no second model call
    expect(screen.getByRole('textbox', { name: 'Your sentence' })).toHaveValue('Hope the ants are gone.');
    expect(mockFetch.mock.calls.filter(([path]) => path.endsWith('/ai-options'))).toHaveLength(1);
    expect(screen.queryByText(/Follow-ups/)).not.toBeInTheDocument(); // one text, no reminder
  });

  it('AI ideas about a complaint: the note says so and the sentence stays', async () => {
    answers['ai-options'] = { options: [], skipReason: 'This note sounds like a complaint.' };
    render(<ReviewTextCompose visitId={VISIT} onShowCode={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Write with AI' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('sounds like a complaint');
    expect(screen.getByRole('textbox', { name: 'Your sentence' })).toHaveValue('Thanks for having us out.');
  });
});

it('finds a customer after two letters and hands back the visit', async () => {
  const customer = { visitId: VISIT, name: 'Morgan P.', street: 'Palm Ave', city: 'Ellenton', visitedOn: '2026-12-18', alreadyReviewed: true };
  answers.customers = { customers: [customer] };
  const onPick = vi.fn();
  render(<FindReviewCustomer onPick={onPick} />);
  const box = screen.getByRole('searchbox', { name: 'Customer name' });
  fireEvent.change(box, { target: { value: 'm' } });
  await new Promise((resolve) => { setTimeout(resolve, 350); });
  expect(mockFetch).not.toHaveBeenCalled();
  fireEvent.change(box, { target: { value: 'mor' } });
  const row = await screen.findByRole('button', { name: /Morgan P\./ });
  expect(row).toHaveTextContent('Palm Ave, Ellenton · visited Dec 18');
  expect(row).toHaveTextContent('Already left a review');
  fireEvent.click(row);
  expect(onPick).toHaveBeenCalledWith(customer);
});

describe('in the Show a code drawer', () => {
  const open = async () => {
    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={{ role: 'technician' }} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Review' }));
    await screen.findByRole('img', { name: /Google review/ }, { timeout: 5000 });
  };
  it('switch off: no way to a customer or a text', async () => {
    answers.setup = { enabled: false };
    await open();
    expect(screen.queryByRole('button', { name: 'Find a customer' })).not.toBeInTheDocument();
  }, 10000);
  it('switch on: Review, Find a customer, their text, and Back', async () => {
    answers.customers = { customers: [{ visitId: VISIT, name: 'Morgan P.', city: 'Ellenton', visitedOn: '2026-12-18' }] };
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Find a customer' }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'mor' } });
    fireEvent.click(await screen.findByRole('button', { name: /Morgan P\./ }));
    expect(await screen.findByRole('dialog', { name: 'Text review link' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Send text' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('searchbox')).toBeInTheDocument();
  }, 10000);
});
