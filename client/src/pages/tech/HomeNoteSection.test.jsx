// @vitest-environment jsdom
// "About this home": read, add, edit, the stale-save notice, and the quiet states. Staff only; the customer never sees it.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HomeNoteSection, { homeNoteFor } from './HomeNoteSection';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const PATH = '/admin/customers/c1/home-note';
const CUSTOMER = 'c1';
const NOTE = { id: 'note-a', body: 'Side gate sticks. Dog stays inside.', revision: 3, updatedAt: '2026-11-26T15:00:00.000Z', updatedByFirstName: 'Ada' };
const refusal = (status, details, message = 'refused') => Object.assign(new Error(message), { status, details });
const bar = () => screen.queryByLabelText('About this home');
// Nothing typed: the bar is empty, or the whole section is gone.
const expectNoDraft = () => expect(bar()?.value || '').toBe('');
const expectNoNote = () => { expect(bar()).toBeInTheDocument(); expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull(); };
const puts = (request) => request.mock.calls.filter(([, options]) => options?.method === 'PUT');

describe('HomeNoteSection (office page: reads its own path)', () => {
  it('shows the note with who changed it and when', async () => {
    render(<HomeNoteSection request={vi.fn(async () => ({ note: NOTE, editable: true, customerId: CUSTOMER }))} path={PATH} />);
    expect(await screen.findByText(NOTE.body)).toBeInTheDocument();
    expect(screen.getByText('About this home')).toBeInTheDocument();
    expect(screen.getByText(/Updated Nov 26, 2026 by Ada/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('a note that may only be read shows without the bar or Edit, and with no note there is nothing', async () => {
    const { unmount } = render(<HomeNoteSection request={vi.fn(async () => ({ note: NOTE, editable: false, customerId: CUSTOMER }))} path={PATH} />);
    expect(await screen.findByText(NOTE.body)).toBeInTheDocument();
    expect(bar()).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    unmount();
    const request = vi.fn(async () => ({ note: null, editable: false, customerId: CUSTOMER }));
    const { container } = render(<HomeNoteSection request={request} path={PATH} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('with no note the empty bar is there to type in, and Enter saves', async () => {
    const request = vi.fn(async (_path, options) => ({ note: options ? { ...NOTE, body: 'Dog bites' } : null, editable: true, customerId: CUSTOMER }));
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.change(await screen.findByLabelText('About this home'), { target: { value: 'Dog bites' } });
    fireEvent.keyDown(bar(), { key: 'Enter' });
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(JSON.parse(puts(request)[0][1].body)).toMatchObject({ body: 'Dog bites', expectedNoteId: null });
    expectNoDraft();
  });

  it('new words are added under the note on their own line, and to the newer note after a conflict', async () => {
    const theirs = { ...NOTE, id: 'note-b', body: 'Their newer text', revision: 4 };
    let calls = 0;
    const request = vi.fn(async (_path, options) => {
      if (options?.method !== 'PUT') return { note: NOTE, editable: true, customerId: CUSTOMER };
      calls += 1;
      if (calls === 1) throw refusal(409, { code: 'note_changed', note: theirs });
      return { note: theirs };
    });
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.change(await screen.findByLabelText('About this home'), { target: { value: 'Knock first.' } });
    expect(screen.getByText(NOTE.body)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(request)).toHaveLength(2));
    expect(puts(request).map(([, options]) => JSON.parse(options.body).body)).toEqual([`${NOTE.body}\nKnock first.`, 'Their newer text\nKnock first.']);
  });

  it('Edit waits for a save in progress, so its answer is never lost', async () => {
    let finish;
    const request = vi.fn((_path, options) => (options?.method === 'PUT'
      ? new Promise((resolve) => { finish = resolve; })
      : Promise.resolve({ note: NOTE, editable: true, customerId: CUSTOMER })));
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.change(await screen.findByLabelText('About this home'), { target: { value: 'Knock first.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
    await act(async () => finish({ note: { ...NOTE, body: 'Knock first, saved.', revision: 9 } }));
    expect(screen.getByText('Knock first, saved.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled();
  });

  it('Edit brings along the words already typed', async () => {
    render(<HomeNoteSection request={vi.fn(async () => ({ note: NOTE, editable: true, customerId: CUSTOMER }))} path={PATH} />);
    fireEvent.change(await screen.findByLabelText('About this home'), { target: { value: 'Knock first.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(bar()).toHaveValue(`${NOTE.body}\nKnock first.`);
  });

  it('emptying the bar on a conflict lets the draft go and shows the newer note', async () => {
    const theirs = { ...NOTE, body: 'Their newer text', revision: 4 };
    const request = vi.fn(async (_path, options) => {
      if (options?.method === 'PUT') throw refusal(409, { note: theirs });
      return { note: NOTE, editable: true, customerId: CUSTOMER };
    });
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.change(await screen.findByLabelText('About this home'), { target: { value: 'Knock first.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByTestId('home-note-conflict');
    fireEvent.change(bar(), { target: { value: '' } });
    await waitFor(() => expect(screen.queryByTestId('home-note-conflict')).toBeNull());
    expect(screen.getByText('Their newer text')).toBeInTheDocument();
  });

  it('saves an edit against the time the note had when editing started, and shows Saved.', async () => {
    const request = vi.fn(async (_path, options) => (options?.method === 'PUT'
      ? { note: { ...NOTE, body: 'New text', updatedAt: '2026-11-26T16:00:00.000Z' } }
      : { note: NOTE, editable: true, customerId: CUSTOMER }));
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const box = screen.getByLabelText('About this home');
    expect(box).toHaveValue(NOTE.body);
    fireEvent.change(box, { target: { value: 'New text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(screen.getByText('New text')).toBeInTheDocument();
    expect(puts(request)[0][0]).toBe(PATH);
    expect(JSON.parse(puts(request)[0][1].body)).toEqual({ body: 'New text', expectedNoteId: NOTE.id, expectedRevision: NOTE.revision, expectedCustomerId: CUSTOMER });
  });

  it('counts past 1000 (a joined note can be longer), and will not save until it is shortened', async () => {
    const long = { ...NOTE, body: 'x'.repeat(1500) };
    const request = vi.fn(async () => ({ note: long, editable: true, customerId: CUSTOMER }));
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('About this home')).toHaveValue(long.body);
    expect(screen.getByText(/1500\/1000/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'y'.repeat(1000) } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('on a stale save shows their newer text; Keep editing pins their time, Cancel drops the draft', async () => {
    const theirs = { ...NOTE, id: 'note-b', body: 'Their newer text', revision: 4, updatedAt: '2026-11-26T15:30:00.000Z', updatedByFirstName: 'Sam' };
    let calls = 0;
    const request = vi.fn(async (_path, options) => {
      if (options?.method !== 'PUT') return { note: NOTE, editable: true, customerId: CUSTOMER };
      calls += 1;
      if (calls === 1) throw refusal(409, { code: 'note_changed', note: theirs });
      return { note: { ...NOTE, body: 'Mine', updatedAt: '2026-11-26T16:00:00.000Z' } };
    });
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Someone else changed this note.')).toBeInTheDocument();
    expect(screen.getByText('Their newer text')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('About this home')).toHaveValue('Mine');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(JSON.parse(puts(request)[0][1].body).expectedRevision).toBe(NOTE.revision);
    expect(JSON.parse(puts(request)[1][1].body)).toMatchObject({ expectedNoteId: 'note-b', expectedRevision: 4 });
  });

  it('Cancel on a stale save shows the newer note and closes the editor', async () => {
    const theirs = { ...NOTE, body: 'Their newer text' };
    const request = vi.fn(async (_path, options) => {
      if (options?.method === 'PUT') throw refusal(409, { note: theirs });
      return { note: NOTE, editable: true, customerId: CUSTOMER };
    });
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(within(await screen.findByTestId('home-note-conflict')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('home-note-conflict')).toBeNull());
    expect(screen.getByText('Their newer text')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('shows the server\'s reason when a save is refused, and keeps the editor open', async () => {
    const request = vi.fn(async (_path, options) => {
      if (options?.method === 'PUT') throw refusal(400, {}, 'The note must be text.');
      return { note: null, editable: true, customerId: CUSTOMER };
    });
    render(<HomeNoteSection request={request} path={PATH} />);
    await screen.findByLabelText('About this home');
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('The note must be text.')).toBeInTheDocument();
    expect(screen.getByLabelText('About this home')).toBeInTheDocument();
  });

  it('an unreadable success answer (no note field) keeps the draft and says the save is unconfirmed', async () => {
    const request = vi.fn(async (_path, options) => (options?.method === 'PUT' ? {} : { note: NOTE, editable: true, customerId: CUSTOMER }));
    render(<HomeNoteSection request={request} path={PATH} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Could not confirm the save/)).toBeInTheDocument();
    expect(screen.getByLabelText('About this home')).toHaveValue('Mine');
    expect(screen.queryByText('Saved.')).toBeNull();
  });

  it('renders nothing for a 403 and offers Retry when the read fails', async () => {
    const { container } = render(<HomeNoteSection request={vi.fn(async () => { throw refusal(403, {}); })} path={PATH} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    cleanup();
    const flaky = vi.fn().mockRejectedValueOnce(refusal(500, {})).mockResolvedValueOnce({ note: NOTE, editable: true, customerId: CUSTOMER });
    render(<HomeNoteSection request={flaky} path={PATH} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(NOTE.body)).toBeInTheDocument();
  });
});

describe('HomeNoteSection inside the Visit Brief (note rides the brief answer)', () => {
  const services = [{ id: 'a' }, { id: 'b' }];
  const answered = (note) => ({ b: { brief: { homeNote: { note, customerId: CUSTOMER } } } });

  it('shows the note the brief carried without asking the server, and refreshes the brief after a save', async () => {
    const request = vi.fn(async () => ({ note: { ...NOTE, body: 'New text' } }));
    const onSaved = vi.fn();
    render(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(NOTE)} onSaved={onSaved} />);
    expect(screen.getByText(NOTE.body)).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(puts(request)[0][0]).toBe('/admin/schedule/b/home-note');
  });

  it('a brief that refreshes under an open editor does not move the pinned revision: Save sends the ORIGINAL one', async () => {
    const request = vi.fn(async () => ({ note: { ...NOTE, body: 'Mine' } }));
    const newer = { ...NOTE, body: 'Changed by someone', revision: 4, updatedAt: '2026-11-26T15:45:00.000Z' };
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(NOTE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Mine' } });
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(newer)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(request)).toHaveLength(1));
    expect(JSON.parse(puts(request)[0][1].body)).toEqual({ body: 'Mine', expectedNoteId: NOTE.id, expectedRevision: NOTE.revision, expectedCustomerId: CUSTOMER });
  });

  it('a refreshed brief brings a newer note down when no editor is open', async () => {
    const { rerender } = render(<HomeNoteSection request={vi.fn()} stopKey="stop-1" services={services} byService={answered(NOTE)} />);
    rerender(<HomeNoteSection request={vi.fn()} stopKey="stop-1" services={services} byService={answered({ ...NOTE, body: 'From the refreshed brief' })} />);
    expect(await screen.findByText('From the refreshed brief')).toBeInTheDocument();
  });

  it('null note reads No note yet; no member that carried the key shows nothing', () => {
    const { container, rerender } = render(<HomeNoteSection request={vi.fn()} stopKey="stop-1" services={services} byService={answered(null)} />);
    expectNoNote();
    rerender(<HomeNoteSection request={vi.fn()} stopKey="stop-1" services={services} byService={{ a: { brief: { brief: null } } }} />);
    expect(container).toBeEmptyDOMElement();
    expect(homeNoteFor(services, { a: { brief: { homeNote: { note: null, customerId: CUSTOMER } } }, b: { brief: { homeNote: { note: NOTE, customerId: CUSTOMER } } } })).toMatchObject({ id: 'a', note: null, customerId: CUSTOMER });
  });

  it('a different stopKey drops the draft and its pinned route at once; a late answer from the old stop is ignored', async () => {
    let release;
    const request = vi.fn((_path, options) => (options?.method === 'PUT' ? new Promise((resolve) => { release = () => resolve({ note: { ...NOTE, body: 'Mine' } }); }) : Promise.resolve({})));
    const onSaved = vi.fn();
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(NOTE)} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByLabelText('About this home')).toBeDisabled();
    // The new stop's brief is still loading (no homeNote yet) and is the SAME customer: still a different stop.
    rerender(<HomeNoteSection request={request} stopKey="stop-2" services={[{ id: 'z' }]} byService={{}} onSaved={onSaved} />);
    expectNoDraft();
    expect(screen.queryByText('Edit')).toBeNull();
    rerender(<HomeNoteSection request={request} stopKey="stop-2" services={[{ id: 'z' }]} byService={{ z: { brief: { homeNote: { note: null, customerId: CUSTOMER } } } }} onSaved={onSaved} />);
    release();
    await waitFor(() => expectNoNote());
    expectNoDraft();
    expect(screen.queryByText('Saved.')).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
    expect(puts(request)).toHaveLength(1);
    expect(puts(request)[0][0]).toBe('/admin/schedule/b/home-note');
  });

  it('a different customer under the same stopKey also drops the draft', async () => {
    const request = vi.fn(async () => ({}));
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(NOTE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={{ b: { brief: { homeNote: { note: null, customerId: 'c2' } } } }} />);
    await waitFor(() => expectNoDraft());
    expectNoNote();
  });

  it('a visit that moved to another customer is refused: the error shows, no conflict card', async () => {
    const request = vi.fn(async () => { throw refusal(409, { code: 'customer_changed' }, 'This visit now belongs to another customer. Reload it.'); });
    render(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(null)} />);
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/now belongs to another customer/)).toBeInTheDocument();
    expect(screen.queryByTestId('home-note-conflict')).toBeNull();
  });

  it('a refresh that omits the note (lookup failed) leaves an open draft exactly as typed, pinned route and revision intact', async () => {
    const request = vi.fn(async () => ({ note: { ...NOTE, body: 'Mine' } }));
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(NOTE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Half typed note' } });
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={{ b: { brief: { brief: null } } }} />);
    expect(screen.getByLabelText('About this home')).toHaveValue('Half typed note');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(request)).toHaveLength(1));
    expect(puts(request)[0][0]).toBe('/admin/schedule/b/home-note');
    expect(JSON.parse(puts(request)[0][1].body)).toEqual({ body: 'Half typed note', expectedNoteId: NOTE.id, expectedRevision: NOTE.revision, expectedCustomerId: CUSTOMER });
  });

  it('a grouped stop that switches which member supplies the note (same customer) keeps the draft and its pin', async () => {
    const request = vi.fn(async () => ({ note: { ...NOTE, body: 'Mine' } }));
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(NOTE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Still mine' } });
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={{ a: { brief: { homeNote: { note: { ...NOTE, revision: 5 }, customerId: CUSTOMER } } } }} />);
    expect(screen.getByLabelText('About this home')).toHaveValue('Still mine');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(request)).toHaveLength(1));
    // Saved against the revision and route it was started from; the server answers 409 if the note moved on.
    expect(puts(request)[0][0]).toBe('/admin/schedule/b/home-note');
    expect(JSON.parse(puts(request)[0][1].body).expectedRevision).toBe(NOTE.revision);
  });

  it('shows nothing when the schedule row is now for another customer than the note it carries, and drops an open draft', async () => {
    const request = vi.fn(async () => ({}));
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: CUSTOMER }]} byService={answered(NOTE)} />);
    expect(screen.getByText(NOTE.body)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'typed for the old customer' } });
    // A merge or undo moved the visit; the retained brief still carries the old customer's note under the same visit id.
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: 'c2' }]} byService={answered(NOTE)} />);
    expect(screen.queryByText(NOTE.body)).toBeNull();
    expectNoDraft();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    // The refreshed brief for the new customer shows again, with no draft left over.
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: 'c2' }]} byService={{ b: { brief: { homeNote: { note: null, customerId: 'c2' } } } }} />);
    expectNoNote();
    expectNoDraft();
    expect(puts(request)).toHaveLength(0);
  });

  it('a schedule row without a customer id cannot be compared, so the carried note still shows', () => {
    render(<HomeNoteSection request={vi.fn()} stopKey="stop-1" services={[{ id: 'b' }]} byService={answered(NOTE)} />);
    expect(screen.getByText(NOTE.body)).toBeInTheDocument();
  });

  it('a merge moves the visit to another customer and the refreshed brief omits the note: the draft is gone, same stopKey', async () => {
    const request = vi.fn(async () => ({}));
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: CUSTOMER }]} byService={answered(NOTE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'typed for customer A' } });
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: 'c2' }]} byService={{ b: { brief: { brief: null } } }} />);
    expectNoDraft();
    // Even when the brief later carries the new customer's note, the old draft does not come back.
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: 'c2' }]} byService={{ b: { brief: { homeNote: { note: null, customerId: 'c2' } } } }} />);
    expectNoNote();
    expectNoDraft();
    expect(puts(request)).toHaveLength(0);
  });

  it('a note with no author (a merged note) reads Updated <date> with no name', () => {
    render(<HomeNoteSection request={vi.fn()} stopKey="stop-1" services={[{ id: 'b' }]} byService={answered({ ...NOTE, updatedByFirstName: null })} />);
    expect(screen.getByText('Updated Nov 26, 2026')).toBeInTheDocument();
  });

  it('an explicit null customer on the schedule row (the visit lost its customer) hides the note and drops the draft; an absent field is only unknown', () => {
    const request = vi.fn(async () => ({}));
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: CUSTOMER }]} byService={answered(NOTE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'draft' } });
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: null }]} byService={answered(NOTE)} />);
    expect(screen.queryByText(NOTE.body)).toBeNull();
    expectNoDraft();
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customerId: null }]} byService={answered(NOTE)} />);
    expect(screen.queryByText(NOTE.body)).toBeNull();
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b' }]} byService={answered(NOTE)} />);
    expect(screen.getByText(NOTE.body)).toBeInTheDocument();
    expectNoDraft();
  });

  it('when the member editing began is no longer the technician\'s, a current sibling confirming the SAME customer takes the save, with the pinned note id and revision', async () => {
    const request = vi.fn(async () => ({ note: { ...NOTE, body: 'Mine' } }));
    const first = [{ id: 'b', customer_id: CUSTOMER, status: 'confirmed' }, { id: 'd', customer_id: CUSTOMER, status: 'confirmed' }];
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={first} byService={answered(NOTE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: 'Mine' } });
    // Member b completes off the technician's list; sibling d (same customer) is still his.
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: CUSTOMER, status: 'cancelled' }, first[1]]} byService={{ d: { brief: { brief: null } } }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(request)).toHaveLength(1));
    expect(puts(request)[0][0]).toBe('/admin/schedule/d/home-note');
    expect(JSON.parse(puts(request)[0][1].body)).toEqual({ body: 'Mine', expectedNoteId: NOTE.id, expectedRevision: NOTE.revision, expectedCustomerId: CUSTOMER });
  });

  it('a sibling for a DIFFERENT customer is never used, and a still-current original member keeps its own route', async () => {
    const request = vi.fn(async () => ({ note: { ...NOTE, body: 'Mine' } }));
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: CUSTOMER, status: 'confirmed' }, { id: 'd', customer_id: 'c2', status: 'confirmed' }]} byService={answered(NOTE)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'b', customer_id: CUSTOMER, status: 'cancelled' }, { id: 'd', customer_id: 'c2', status: 'confirmed' }]} byService={{}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts(request)).toHaveLength(1));
    expect(puts(request)[0][0]).toBe('/admin/schedule/b/home-note');
  });

  it('every fresh brief answer is reconciled, even a repeated null: a note someone else deleted disappears', async () => {
    const request = vi.fn(async () => ({ note: { ...NOTE, id: 'note-new', revision: 1 } }));
    const { rerender } = render(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(null)} />);
    fireEvent.change(screen.getByLabelText('About this home'), { target: { value: NOTE.body } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(screen.getByText(NOTE.body)).toBeInTheDocument();
    // Someone else deletes it; the next brief read says null again (a new answer object, the same null as before).
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={answered(null)} />);
    await waitFor(() => expectNoNote());
  });
});
