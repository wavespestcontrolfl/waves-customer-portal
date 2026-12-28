// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import InsertLinkSheet from './InsertLinkSheet';

const FILES = [
  { id: 'f1', title: 'Synthetic liability policy', category: 'insurance', expiration_date: '2027-03-01' },
  { id: 'f2', title: 'Synthetic poster', category: 'safety' },
];
const WRITTEN = [{ id: 'w1', title: 'Synthetic handbook', staff_kind: 'policy', version_id: 'v1' }];
const reply = (body, status = 200) => ({ ok: status < 400, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body });
let filesReply;
const signIn = (role) => localStorage.setItem('waves_admin_user', JSON.stringify({ id: 's1', role }));
beforeEach(() => {
  filesReply = () => reply({ documents: FILES });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (url.endsWith('/admin/timetracking/documents')) return filesReply();
    if (url.endsWith('/documents/f1/download')) return reply({ url: 'https://files.example/f1' });
    if (url.endsWith('/staff-documents/availability')) return reply({ available: true });
    if (url.endsWith('/tech/staff-documents/')) return reply({ documents: WRITTEN });
    throw new Error(`Unexpected request: ${url}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

const draw = () => {
  const onPick = vi.fn();
  render(<InsertLinkSheet open onClose={() => {}} links={[]} onPick={onPick} />);
  return onPick;
};
const openScreen = () => fireEvent.click(screen.getByRole('button', { name: 'Open company documents' }));

describe('Quick Links company documents', () => {
  it('a technician has no company documents and nothing is asked', () => {
    signIn('technician');
    draw();
    expect(screen.queryByText('Company documents')).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('an admin sees uploaded and written documents by group, with the empty places named', async () => {
    signIn('admin');
    draw();
    openScreen();
    const insurance = await screen.findByRole('region', { name: 'Insurance' });
    expect(insurance).toHaveTextContent('Synthetic liability policy');
    expect(insurance).toHaveTextContent('Expires Mar 1, 2027');
    expect(screen.getByRole('region', { name: 'Licenses' })).toHaveTextContent('Nothing here yet.');
    expect(screen.getByRole('region', { name: 'Other company files' })).toHaveTextContent('Synthetic poster');
    const employee = screen.getByRole('region', { name: 'Employee documents' });
    expect(within(employee).getByRole('link', { name: 'Open Synthetic handbook' })).toHaveAttribute('href', '/admin/timetracking?tab=documents&document=w1&version=v1');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search company documents' }), { target: { value: 'insurance' } });
    expect(screen.queryByText('Synthetic poster')).not.toBeInTheDocument();
    expect(screen.getByText('Synthetic liability policy')).toBeInTheDocument();
  });

  it('Open shows the file in its own tab and never puts it in the message', async () => {
    signIn('admin');
    const tab = { location: { assign: vi.fn() }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab);
    const onPick = draw();
    openScreen();
    fireEvent.click(await screen.findByRole('button', { name: 'Open Synthetic liability policy' }));
    await waitFor(() => expect(tab.location.assign).toHaveBeenCalledWith('https://files.example/f1'));
    expect(onPick).not.toHaveBeenCalled();
  });

  it('a failed read says so, never "Nothing here yet", and can be tried again', async () => {
    signIn('admin');
    filesReply = () => reply({ error: 'down' }, 500);
    draw();
    openScreen();
    await screen.findByText('Could not load every document.');
    expect(screen.queryByText('Nothing here yet.')).not.toBeInTheDocument();
    filesReply = () => reply({ documents: FILES });
    fireEvent.click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(await screen.findByText('Synthetic poster')).toBeInTheDocument();
  });
});
