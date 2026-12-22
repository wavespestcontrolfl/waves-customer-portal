// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
vi.mock('../../utils/admin-fetch', () => ({ adminFetch: (...args) => mockFetch(...args) }));
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,MOCKQR' } }));
import TechWalkupQrDrawer from './TechWalkupQrDrawer';

const WORDS = 'By tapping Text me the link, you ask Waves to send one text.';
const refuse = (status, message) => Object.assign(new Error(message), { status });
let setup; let answer;
const posts = () => mockFetch.mock.calls.filter(([, options]) => options?.method === 'POST');

beforeEach(() => {
  window.scrollTo = vi.fn();
  setup = { enabled: true, consentText: WORDS };
  answer = { sent: true };
  mockFetch.mockReset().mockImplementation(async (path, options) => {
    if (options?.method !== 'POST') return path.includes('walkup-link-text') ? setup : { enabled: false };
    if (answer instanceof Error) throw answer;
    return answer;
  });
});
afterEach(cleanup);

const show = async () => {
  render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={{ role: 'technician', name: 'Jordan Lee' }} />);
  await screen.findByRole('img', { name: 'QR code: Scan for a quote' }, { timeout: 5000 });
};
const type = async (phone = '9415550177') => {
  await show();
  fireEvent.click(await screen.findByRole('button', { name: 'Text the link' }));
  fireEvent.change(screen.getByLabelText('Your mobile number'), { target: { value: phone } });
  return screen.getByRole('button', { name: 'Text me the link' });
};

describe('Text me the link', () => {
  it('switch off: no button', async () => {
    setup = { enabled: false };
    await show();
    expect(screen.queryByRole('button', { name: 'Text the link' })).not.toBeInTheDocument();
  });

  it('shows the words agreed to, sends once, then Done returns to the code', async () => {
    const button = await type();
    const dialog = screen.getByRole('dialog', { name: 'Text me the link' });
    expect(dialog).toHaveTextContent(WORDS);
    expect(dialog.textContent).not.toMatch(/credit|pay|technician|Jordan/i);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText('Sent to (941) 555-0177')).toBeInTheDocument();
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0][1].body)).toEqual({ phone: '(941) 555-0177' });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('dialog', { name: 'Show a code' })).toBeInTheDocument();
  });

  it('a text on its way cannot be cancelled', async () => {
    let finish;
    answer = new Promise((resolve) => { finish = resolve; });
    fireEvent.click(await type());
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    finish({ sent: true });
    expect(await screen.findByRole('button', { name: 'Done' })).toBeEnabled();
  });

  it('a wrong number is kept and can be corrected', async () => {
    answer = refuse(422, 'Check the number. It needs 10 digits.');
    fireEvent.click(await type('941555'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Check the number');
    expect(screen.getByLabelText('Your mobile number')).toHaveValue('941555');
  });

  it('a refused number is shown, so a typo can be changed', async () => {
    answer = refuse(409, 'We could not text that number. Scan the code instead.');
    fireEvent.click(await type());
    expect(await screen.findByText('(941) 555-0177')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Change number' }));
    expect(screen.getByLabelText('Your mobile number')).toHaveValue('');
  });

  it.each([
    ['a refusal', refuse(409, 'We could not text that number. Scan the code instead.'), /could not text that number/],
    ['no answer', new Error('Failed to fetch'), /not sure it went/],
    ['a server fault', refuse(500, 'Internal server error'), /not sure it went/],
  ])('after %s the send button is gone and the code is one tap away', async (_label, error, words) => {
    answer = error;
    fireEvent.click(await type());
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(screen.queryByRole('button', { name: 'Text me the link' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show the code' }));
    expect(await screen.findByRole('dialog', { name: 'Show a code' })).toBeInTheDocument();
  });
});
