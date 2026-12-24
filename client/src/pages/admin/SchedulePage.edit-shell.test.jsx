// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { EditServiceModal } from './SchedulePage';

const slotCheckState = vi.hoisted(() => ({}));
vi.mock('../../components/schedule/useSlotConflicts', () => ({
  useSlotConflicts: (args) => { slotCheckState.args = args; return { conflicts: [], shiftWarning: slotCheckState.shiftWarning }; },
}));
const bestTimesState = vi.hoisted(() => ({ availability: undefined }));
vi.mock('../../components/schedule/useBestTimes', () => ({
  useBestTimes: (args) => {
    bestTimesState.args = args;
    return { pickedByTech: [], availability: bestTimesState.availability };
  },
}));
const saveNotice = vi.hoisted(() => ({ shown: [] }));
vi.mock('../../components/schedule/ScheduleSaveNotice', async (importOriginal) => ({
  ...(await importOriginal()),
  showScheduleSaveNotice: (message) => { saveNotice.shown.push(message); },
}));
const service = { id: 'fixture-visit', customerId: 'fixture-account', customerName: 'Fixture account', serviceType: 'Pest Control', scheduledDate: '2035-01-02', windowStart: '08:00', windowEnd: '09:00', status: 'confirmed', notes: 'Existing note' };
// Structural round 3 on #4657: the debounced money preview is a
// non-GET call too (POST .../update-details/preview) but never
// persists anything — excluded so "a write happened" still means the
// real PUT save.
const writes = () => fetch.mock.calls.filter(([url, options]) => (
  options?.method && options.method !== 'GET' && !url.includes('/update-details/preview')
));

beforeEach(() => {
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));

});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetAllMocks(); bestTimesState.availability = undefined; saveNotice.shown.length = 0; slotCheckState.shiftWarning = undefined; });

function Harness({ onSaved = vi.fn() }) {
  const [open, setOpen] = React.useState(false);
  return <>
    <button onClick={(event) => { event.currentTarget.focus(); setOpen(true); }}>Edit visit</button>
    {open && <EditServiceModal service={service} technicians={[]} onClose={() => setOpen(false)} onSaved={onSaved} />}
  </>;
}

it('names the editor, traps focus, locks background scrolling, and returns focus on Escape without writes', async () => {
  render(<Harness />);
  const trigger = screen.getByRole('button', { name: 'Edit visit' });
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog', { name: 'Edit appointment' });
  expect(dialog).toHaveFocus();
  expect(document.body.style.position).toBe('fixed');
  const first = within(dialog).getByRole('button', { name: 'Cancel appointment' });
  first.focus();
  fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
  expect(dialog).toContainElement(document.activeElement);
  expect(first).not.toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
  expect(document.body.style.position).toBe('');
  expect(writes()).toHaveLength(0);
});

it('keeps cancellation focus and Escape within the nested confirmation', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  const trigger = screen.getByRole('button', { name: 'Cancel appointment' });
  fireEvent.click(trigger);
  expect(screen.getByRole('dialog', { name: 'Cancel appointment' })).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Cancel appointment' })).not.toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: 'Edit appointment' })).toBeInTheDocument();
  expect(trigger).toHaveFocus();
  expect(writes()).toHaveLength(0);
});

it('retains edits after a failed save and prevents duplicate saves and dismissal while pending', async () => {
  let rejectSave;
  let attempts = 0;
  fetch.mockImplementation(async (url) => {
    if (url.endsWith('/update-details')) {
      attempts += 1;
      if (attempts === 1) return new Promise((resolve, reject) => { rejectSave = reject; });
      return { ok: true, json: async () => ({}) };
    }
    return { ok: true, json: async () => url.endsWith('/admin/discounts') ? [] : {} };
  });
  const onSaved = vi.fn();
  render(<Harness onSaved={onSaved} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  const notes = screen.getByDisplayValue('Existing note');
  fireEvent.change(notes, { target: { value: 'Updated note' } });
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  // Every money figure now waits on a debounced server preview before Save
  // enables (structural round 3 on #4657) — this test isn't about that
  // round trip, so just let it land before exercising the double-click /
  // failed-save flow it actually pins.
  await waitFor(() => expect(save).toBeEnabled(), { timeout: 2000 });
  fireEvent.click(save);
  fireEvent.click(save);
  // Codex pre-push audit P1 (round 4 on #4657, :2936): handleSave now
  // re-probes the stacking gate on every save before it actually POSTs —
  // the write lands one microtask after the click.
  await waitFor(() => expect(writes()).toHaveLength(1));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.getByRole('dialog', { name: 'Edit appointment' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
  await act(async () => rejectSave(new Error('Synthetic save failure')));
  expect(await screen.findByRole('alert')).toHaveTextContent('Save failed: Synthetic save failure');
  expect(notes).toHaveValue('Updated note');
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(writes()).toHaveLength(2);
  expect(JSON.parse(writes()[1][1].body)).toMatchObject({ notes: 'Updated note', createInvoice: false });
});

it('keeps a failed cancellation open for retry and blocks duplicate cancellation while pending', async () => {
  let rejectCancel;
  let attempts = 0;
  fetch.mockImplementation(async (url) => {
    if (url.endsWith('/status')) {
      attempts += 1;
      if (attempts === 1) return new Promise((resolve, reject) => { rejectCancel = reject; });
    }
    return { ok: true, json: async () => url.endsWith('/admin/discounts') ? [] : {} };
  });
  const onSaved = vi.fn();
  render(<Harness onSaved={onSaved} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel appointment' }));
  const confirmation = screen.getByRole('dialog', { name: 'Cancel appointment' });
  const cancel = within(confirmation).getByRole('button', { name: 'Cancel appointment' });
  fireEvent.click(cancel);
  fireEvent.click(cancel);
  await waitFor(() => expect(attempts).toBe(1));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(confirmation).toBeInTheDocument();
  expect(within(confirmation).getByRole('button', { name: 'Keep appointment' })).toBeDisabled();
  await act(async () => rejectCancel(new Error('Synthetic cancel failure')));
  expect(within(confirmation).getByRole('alert')).toHaveTextContent('Failed to cancel appointment: Synthetic cancel failure');
  fireEvent.click(cancel);
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(attempts).toBe(2);
  expect(screen.queryByRole('dialog', { name: 'Cancel appointment' })).not.toBeInTheDocument();
});

it('re-entering the stored time (HH:MM:SS vs HH:MM) is not an edit', () => {
  bestTimesState.availability = {
    pickedDate: '2035-01-02',
    picked: { start: '08:00', fits: false, reason: 'arrival_window', detourMinutes: null },
    days: [{ date: '2035-01-02', status: 'open', hours: [] }],
  };
  render(<EditServiceModal service={{ ...service, windowStart: '08:00:00', windowEnd: '09:00:00' }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
  const dialog = screen.getByRole('dialog', { name: 'Edit appointment' });
  const [start] = dialog.querySelectorAll('input[type="time"]');
  fireEvent.change(start, { target: { value: '10:00' } });
  fireEvent.change(start, { target: { value: '08:00' } });
  expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
});

// ---- a stop shared by two services (owner rulings 2026-10-03) ----
// One request: the save carries the choice (`comboMove`) and the server does
// the edit, the whole-stop move and the text.
const combo = { ...service, visit: { id: 'fixture-stop', serviceCount: 2, liveCount: 2, memberIds: ['fixture-visit', 'fixture-lawn'], liveMemberIds: ['fixture-visit', 'fixture-lawn'], serviceTypes: ['Lawn Care', 'Pest Control'] } };
const writeUrls = () => writes().map(([url, options]) => `${options.method} ${String(url).replace(/^.*\/api/, '')}`);
const okJson = (url) => ({ ok: true, json: async () => (String(url).endsWith('/admin/discounts') ? [] : {}) });
const isPut = (url, options) => String(url).includes('/update-details') && !String(url).includes('/preview') && options?.method === 'PUT';
const PUT = 'PUT /admin/schedule/fixture-visit/update-details';
// The PUT answers `answer`; everything else answers as usual.
const putAnswers = (answer) => fetch.mockImplementation(async (url, options) => (isPut(url, options) ? answer(url, options) : okJson(url)));
const saved = (body) => ({ ok: true, json: async () => ({ success: true, ...body }) });
const openModal = (svc = combo, technicians = []) => {
  if (!fetch.getMockImplementation()) fetch.mockImplementation(async (url) => okJson(url));
  render(<EditServiceModal service={svc} technicians={technicians} onClose={vi.fn()} onSaved={vi.fn()} />);
  return screen.getByRole('dialog', { name: 'Edit appointment' });
};
const openCombo = () => openModal();
const setDate = (dialog, value) => fireEvent.change(dialog.querySelector('input[type="date"]'), { target: { value } });
const techSelectOf = (dialog) => [...dialog.querySelectorAll('select')].find((el) => [...el.options].some((o) => o.value === 'tech-2'));
const TECHS = [{ id: 'tech-1', name: 'Tech One' }, { id: 'tech-2', name: 'Tech Two' }];
// Save enables once the debounced money preview lands (see the save test above).
const clickSave = async () => {
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  await waitFor(() => expect(save).toBeEnabled(), { timeout: 2000 });
  fireEvent.click(save);
};
const body = (index) => JSON.parse(writes()[index][1].body);

it('a combo edited without touching its date, time or technician saves as one ordinary edit', async () => {
  openCombo();
  expect(screen.queryByTestId('combo-move-choice')).not.toBeInTheDocument();
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writeUrls()).toEqual([PUT]);
  expect(body(0)).not.toHaveProperty('comboMove');
});

it('moving a combo together is ONE request that carries the choice and the new slot', async () => {
  const dialog = openCombo();
  setDate(dialog, '2035-01-03');
  const choice = screen.getByTestId('combo-move-choice');
  expect(choice).toHaveTextContent('This stop has 2 services (Lawn Care, Pest Control).');
  expect(within(choice).getByLabelText('Move all of them together')).toBeChecked();
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writeUrls()).toEqual([PUT]);
  expect(body(0)).toMatchObject({ comboMove: 'together', scheduledDate: '2035-01-03', windowStart: '08:00', windowEnd: '09:00' });
  // The stop this form showed rides along, so the server can refuse a changed one.
  expect(body(0).comboVisit).toEqual({ id: 'fixture-stop', memberIds: ['fixture-visit', 'fixture-lawn'], liveCount: 2, liveMemberIds: ['fixture-visit', 'fixture-lawn'] });
  // The whole-stop move owes no series ack.
  expect(body(0).seriesAck).toBeUndefined();
});

it('choosing Separate is the same one request with that choice', async () => {
  const dialog = openCombo();
  setDate(dialog, '2035-01-03');
  fireEvent.click(screen.getByLabelText('Separate: move only this service'));
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(body(0)).toMatchObject({ comboMove: 'separate', scheduledDate: '2035-01-03' });
});

it('the slot check is told that this save writes the length only while the form has one (durationEdit)', () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  const dialog = screen.getByRole('dialog', { name: 'Edit appointment' });
  expect(slotCheckState.args).toMatchObject({ serviceId: 'fixture-visit', durationEdit: true, durationMinutes: 60 });
  const duration = within(dialog).getByText('Duration').parentElement.querySelector('input[type="number"]');
  fireEvent.change(duration, { target: { value: '90' } });
  expect(slotCheckState.args).toMatchObject({ durationEdit: true, durationMinutes: 90 });
  // A blank Duration: the save keeps the stored length, so the check reads the stored length.
  fireEvent.change(duration, { target: { value: '' } });
  expect(slotCheckState.args).toMatchObject({ durationEdit: false, durationMinutes: 0 });
});

it('the open-times list ranks for the form\'s services and carries the move choice; the server adds the shared stop', () => {
  const dialog = openCombo();
  expect(bestTimesState.args).toMatchObject({ serviceId: 'fixture-visit', moveScope: 'together', serviceTypes: ['Pest Control'], serviceKeys: [''] });
  setDate(dialog, '2035-01-03');
  fireEvent.click(screen.getByLabelText('Separate: move only this service'));
  expect(bestTimesState.args).toMatchObject({ moveScope: 'separate', serviceTypes: ['Pest Control'] });
});

it('a technician-only change on a combo asks too (owner ruling), and the request carries the choice and the technician', async () => {
  const dialog = openModal({ ...combo, technicianId: 'tech-1' }, TECHS);
  expect(screen.queryByTestId('combo-move-choice')).not.toBeInTheDocument();
  fireEvent.change(techSelectOf(dialog), { target: { value: 'tech-2' } });
  expect(within(screen.getByTestId('combo-move-choice')).getByLabelText('Move all of them together')).toBeChecked();
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(body(0)).toMatchObject({ comboMove: 'together', technicianId: 'tech-2', scheduledDate: '2035-01-02' });
});

it('the text choice rides the same request; warnings and a skipped text are shown with the saved notice', async () => {
  putAnswers(() => saved({ comboMove: { moved: true, warnings: ['Fixture overlap warning.'], notificationSent: false, notificationSkipped: 'already_at_target' } }));
  const dialog = openCombo();
  setDate(dialog, '2035-01-03');
  const notify = [...dialog.querySelectorAll('select')].find((el) => [...el.options].some((o) => o.value === 'sms'));
  fireEvent.change(notify, { target: { value: 'sms' } });
  await clickSave();
  await waitFor(() => expect(saveNotice.shown).toHaveLength(1));
  expect(body(0).notifyCustomer).toBe(true);
  expect(saveNotice.shown[0]).toContain('Fixture overlap warning.');
  expect(saveNotice.shown[0]).toContain('The stop was already at this time, so no new text was sent.');
});

it('a text that could not be sent is said so', async () => {
  putAnswers(() => saved({ comboMove: { moved: true, notificationSent: false, notificationError: 'the number is opted out' } }));
  const dialog = openCombo();
  setDate(dialog, '2035-01-03');
  const notify = [...dialog.querySelectorAll('select')].find((el) => [...el.options].some((o) => o.value === 'sms'));
  fireEvent.change(notify, { target: { value: 'sms' } });
  await clickSave();
  await waitFor(() => expect(saveNotice.shown).toHaveLength(1));
  expect(saveNotice.shown[0]).toContain('The customer was not texted about the move: the number is opted out.');
});

it('a move the server refused after saving the rest: the save counts (the details are saved) and the notice says the stop did not move', async () => {
  putAnswers(() => saved({ comboMove: { moved: false, error: 'That window is past the end of the workday.', code: 'INVALID_APPOINTMENT_WINDOW' } }));
  const onSaved = vi.fn();
  render(<EditServiceModal service={combo} technicians={[]} onClose={vi.fn()} onSaved={onSaved} />);
  setDate(screen.getByRole('dialog', { name: 'Edit appointment' }), '2035-01-03');
  await clickSave();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(saveNotice.shown).toEqual(['The other changes were saved, but the stop was not moved: That window is past the end of the workday. Reopen the appointment to move it.']);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('a partly finished move and a move that did not confirm are each reported as such, never as "not moved"', async () => {
  let answer = { moved: false, needsAttention: { code: 'VISIT_MOVE_INCOMPLETE', message: 'Only part of this stop finished moving: fixture repair text.' } };
  putAnswers(() => saved({ comboMove: answer }));
  const first = openCombo();
  setDate(first, '2035-01-03');
  await clickSave();
  await waitFor(() => expect(saveNotice.shown).toHaveLength(1));
  expect(saveNotice.shown[0]).toBe('The other changes were saved. Only part of this stop finished moving: fixture repair text.');
  cleanup();
  answer = { moved: null, error: 'connection reset' };
  const second = openCombo();
  setDate(second, '2035-01-03');
  await clickSave();
  await waitFor(() => expect(saveNotice.shown).toHaveLength(2));
  expect(saveNotice.shown[1]).toContain('The move did not confirm, so the stop may or may not have moved: check the schedule.');
  expect(saveNotice.shown[1]).not.toContain('was not moved');
});

it('a refusal before anything was written is shown as the server said it', async () => {
  putAnswers(() => ({ ok: false, status: 409, json: async () => ({ error: 'This stop changed since it was opened. Nothing was changed.', code: 'VISIT_MEMBERSHIP_CHANGED' }) }));
  const dialog = openCombo();
  setDate(dialog, '2035-01-03');
  await clickSave();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Save failed: This stop changed since it was opened. Nothing was changed.');
  expect(alert).not.toHaveTextContent('other changes were saved');
});

it('a length change with "together" is refused before the request; Separate may change it', async () => {
  const dialog = openCombo();
  const [, end] = dialog.querySelectorAll('input[type="time"]');
  setDate(dialog, '2035-01-03');
  fireEvent.change(end, { target: { value: '10:00' } });
  await clickSave();
  expect(await screen.findByRole('alert')).toHaveTextContent("Moving the whole stop keeps each service's length.");
  expect(writes()).toHaveLength(0);
  fireEvent.click(screen.getByLabelText('Separate: move only this service'));
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(body(0)).toMatchObject({ comboMove: 'separate', windowEnd: '10:00' });
});

it('a combo with no set time can be given one: a filled start and end is a move, not a length change', async () => {
  const dialog = openModal({ ...combo, windowStart: '', windowEnd: '' });
  const [start, end] = dialog.querySelectorAll('input[type="time"]');
  fireEvent.change(start, { target: { value: '10:00' } });
  fireEvent.change(end, { target: { value: '11:00' } });
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(body(0)).toMatchObject({ comboMove: 'together', windowStart: '10:00', windowEnd: '11:00' });
});

it('a recurring combo moved together moves this visit only: no "later visits" line, no series ack', async () => {
  const preview = {
    enabled: true, collective: true, deltaDays: 1, movableCount: 2, occurrenceIds: ['occ-1', 'occ-2'],
    skippedCount: 0, exceptionCount: 0, conflictCount: 0, firstAffectedDate: '2035-01-16', lastAffectedDate: '2035-01-30',
  };
  fetch.mockImplementation(async (url) => (String(url).includes('/series-move-preview')
    ? { ok: true, status: 200, json: async () => preview, text: async () => JSON.stringify(preview) }
    : okJson(url)));
  const dialog = openModal({ ...combo, isRecurring: true, recurringPattern: 'quarterly' });
  setDate(dialog, '2035-01-03');
  expect(screen.getByTestId('combo-move-scope')).toHaveTextContent('Only this visit moves. Later visits in the plan stay where they are.');
  // Separate is an ordinary row again: its recurring-plan line comes back.
  fireEvent.click(screen.getByLabelText('Separate: move only this service'));
  expect(await screen.findByTestId('series-move-notice')).toBeInTheDocument();
  expect(screen.queryByTestId('combo-move-scope')).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Move all of them together'));
  expect(screen.queryByTestId('series-move-notice')).not.toBeInTheDocument();
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(body(0).seriesAck).toBeUndefined();
  expect(body(0).seriesAckIds).toBeUndefined();
});

it('the whole form is frozen while a save is in flight', async () => {
  let release;
  putAnswers(() => new Promise((resolve) => { release = () => resolve(saved({})); }));
  const dialog = openCombo();
  expect(screen.getByTestId('edit-appointment-body')).not.toHaveAttribute('inert');
  setDate(dialog, '2035-01-03');
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(screen.getByLabelText('Separate: move only this service')).toBeDisabled();
  expect(screen.getByTestId('edit-appointment-body')).toHaveAttribute('inert');
  await act(async () => release());
});

it('the stop is read live on open: a row opened without a visit summary (Week, List, dispatch board) still gets the choice', async () => {
  fetch.mockImplementation(async (url) => (String(url).includes('/visit-summary')
    ? { ok: true, json: async () => ({ visit: combo.visit }) } : okJson(url)));
  const dialog = openModal(service);
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/admin/schedule/fixture-visit/visit-summary'))).toBe(true));
  setDate(dialog, '2035-01-03');
  expect(await screen.findByTestId('combo-move-choice')).toBeInTheDocument();
});

it('the live read wins over a stale summary: a stop that is no longer shared is an ordinary edit', async () => {
  fetch.mockImplementation(async (url) => (String(url).includes('/visit-summary')
    ? { ok: true, json: async () => ({ visit: null }) } : okJson(url)));
  const dialog = openCombo();
  setDate(dialog, '2035-01-03');
  await waitFor(() => expect(screen.queryByTestId('combo-move-choice')).not.toBeInTheDocument());
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(body(0)).not.toHaveProperty('comboMove');
});

it('a stop with one live service left (the other cancelled) is an ordinary visit: no choice', async () => {
  const dialog = openModal({ ...combo, visit: { ...combo.visit, liveCount: 1 } });
  setDate(dialog, '2035-01-03');
  expect(screen.queryByTestId('combo-move-choice')).not.toBeInTheDocument();
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(body(0)).not.toHaveProperty('comboMove');
});

it('a shared stop the form did not know about: the server refusal re-reads the stop and shows the choice', async () => {
  let summaryReads = 0;
  let refuse = true;
  fetch.mockImplementation(async (url, options) => {
    if (String(url).includes('/visit-summary')) {
      summaryReads += 1;
      // The read on open fails; the read after the refusal answers.
      return summaryReads === 1 ? { ok: false, status: 500, json: async () => ({ error: 'down' }) } : { ok: true, json: async () => ({ visit: combo.visit }) };
    }
    if (isPut(url, options) && refuse) {
      return { ok: false, status: 409, json: async () => ({ error: 'This service is grouped with another at the same stop.', code: 'VISIT_EDIT_SCHEDULE_UNSUPPORTED' }) };
    }
    return okJson(url);
  });
  const dialog = openModal(service);
  setDate(dialog, '2035-01-03');
  expect(screen.queryByTestId('combo-move-choice')).not.toBeInTheDocument();
  await clickSave();
  expect(await screen.findByRole('alert')).toHaveTextContent('This stop has more than one service. Choose how to move it below the date and time, then save again. Nothing was changed.');
  expect(screen.getByTestId('combo-move-choice')).toBeInTheDocument();
  refuse = false;
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(body(0)).not.toHaveProperty('comboMove');
  expect(body(1).comboMove).toBe('together');
});

it('a shared-stop save whose answer never arrives is not called a plain failed save', async () => {
  putAnswers(() => { throw new TypeError('Failed to fetch'); });
  const dialog = openCombo();
  setDate(dialog, '2035-01-03');
  await clickSave();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('The save did not confirm, so it may or may not have gone through, including the move and any customer text. Close this and check the schedule before you save again.');
  expect(alert).not.toHaveTextContent('Save failed');
});

it('the money preview is told when the whole stop moves together, so it plans on the same date as the save', async () => {
  const dialog = openCombo();
  const previews = () => fetch.mock.calls.filter(([url]) => String(url).includes('/update-details/preview')).map(([, options]) => JSON.parse(options.body));
  setDate(dialog, '2035-01-03');
  await waitFor(() => expect(previews().some((b) => b.comboMove === 'together' && b.scheduledDate === '2035-01-03')).toBe(true), { timeout: 3000 });
  fireEvent.click(screen.getByLabelText('Separate: move only this service'));
  await waitFor(() => expect(previews().at(-1)).not.toHaveProperty('comboMove'), { timeout: 3000 });
});

// ---- Codex round 6 on #5838 (owner 2026-10-03: refuse the two risky mixes, then merge) ----
it('together + a technician change on a recurring combo: the scope picker is hidden and the request says this visit only', async () => {
  const dialog = openModal({ ...combo, technicianId: 'tech-1', isRecurring: true, recurringPattern: 'quarterly', recurringParentId: 'series-1' }, TECHS);
  fireEvent.change(techSelectOf(dialog), { target: { value: 'tech-2' } });
  expect(screen.getByTestId('combo-move-scope')).toHaveTextContent('Only this visit moves and changes technician. Later visits in the plan stay where they are, with their technician.');
  expect(screen.queryByText('Apply staff change to')).not.toBeInTheDocument();
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(body(0)).toMatchObject({ comboMove: 'together', technicianId: 'tech-2', assignmentScope: 'this_only' });
});

// Auto-dispatch lock box: shown on every visit auto-dispatch can move (hides only booster-month rows); its value rides the one save.
const occurrence = { ...service, isRecurring: true, recurringParentId: 'fixture-parent', autoDispatchLocked: true };
const savedBody = () => JSON.parse(fetch.mock.calls.find(([url]) => String(url).endsWith('/update-details'))[1].body);

it('shows the auto-dispatch box for recurring, first-visit, and one-time visits, and hides it for a booster-month row', () => {
  const view = render(<EditServiceModal service={occurrence} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByLabelText(/Keep auto-dispatch off this visit/)).toBeChecked();
  view.unmount();
  const parentView = render(<EditServiceModal service={{ ...service, isRecurring: true, recurringParentId: null }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByLabelText(/Keep auto-dispatch off this visit/)).not.toBeChecked();
  parentView.unmount();
  const oneTimeView = render(<EditServiceModal service={service} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByLabelText(/Keep auto-dispatch off this visit/)).not.toBeChecked();
  oneTimeView.unmount();
  render(<EditServiceModal service={{ ...service, isRecurring: false, recurringParentId: 'fixture-parent' }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.queryByText('Keep auto-dispatch off this visit')).not.toBeInTheDocument();
});

it('a cleared auto-dispatch box rides the save with the value the form opened with; an untouched box sends the same value twice', async () => {
  fetch.mockImplementation(async (url) => ({ ok: true, json: async () => (String(url).endsWith('/admin/discounts') ? [] : {}) }));
  const onSaved = vi.fn();
  const view = render(<EditServiceModal service={occurrence} technicians={[]} onClose={vi.fn()} onSaved={onSaved} />);
  expect(screen.getByText('Auto-dispatch will not move this visit. Use this for a promised day or special coordination when no exact time was asked.')).toBeInTheDocument();
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  await waitFor(() => expect(save).toBeEnabled(), { timeout: 2000 });
  fireEvent.click(screen.getByLabelText(/Keep auto-dispatch off this visit/));
  fireEvent.click(save);
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(savedBody()).toMatchObject({ autoDispatchLocked: false, autoDispatchLockedWas: true });
  expect(fetch.mock.calls.filter(([url]) => String(url).includes('/auto-dispatch/'))).toHaveLength(0);
  view.unmount();
  fetch.mockClear();
  const onSaved2 = vi.fn();
  render(<EditServiceModal service={occurrence} technicians={[]} onClose={vi.fn()} onSaved={onSaved2} />);
  const save2 = screen.getByRole('button', { name: 'Save', exact: true });
  await waitFor(() => expect(save2).toBeEnabled(), { timeout: 2000 });
  fireEvent.click(save2);
  await waitFor(() => expect(onSaved2).toHaveBeenCalledOnce());
  expect(savedBody()).toMatchObject({ autoDispatchLocked: true, autoDispatchLockedWas: true });
});

it('checking "Customer asked for this time" replaces the second auto-dispatch checkbox with an inline note without clearing the stored lock', async () => {
  fetch.mockImplementation(async (url) => ({ ok: true, json: async () => (String(url).endsWith('/admin/discounts') ? [] : {}) }));
  const dialog = openModal(occurrence);
  expect(screen.getByLabelText(/Keep auto-dispatch off this visit/)).toBeChecked();
  // Move the visit so "Customer asked for this time" appears.
  setDate(dialog, '2035-01-03');
  const askedTime = screen.getByLabelText('Customer asked for this time');
  expect(askedTime).not.toBeChecked();
  expect(screen.getByLabelText(/Keep auto-dispatch off this visit/)).toBeChecked();
  // Tick "Customer asked for this time": duplicate lock checkbox becomes an inline note.
  fireEvent.click(askedTime);
  expect(screen.getByTestId('auto-dispatch-covered-note')).toHaveTextContent('Auto-dispatch is already off because the customer asked for this time.');
  expect(screen.queryByLabelText(/Keep auto-dispatch off this visit/)).not.toBeInTheDocument();
  // Reverting the date back to original (no move) restores the checkbox because the save will not send customerAskedTime.
  setDate(dialog, '2035-01-02');
  expect(screen.getByLabelText(/Keep auto-dispatch off this visit/)).toBeChecked();
  // Move again (askedTime is still checked in form state) and save: stored lock state is preserved untouched.
  setDate(dialog, '2035-01-03');
  expect(screen.getByTestId('auto-dispatch-covered-note')).toBeInTheDocument();
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(savedBody()).toMatchObject({ autoDispatchLocked: true, autoDispatchLockedWas: true, customerAskedTime: true });
});

it('clearing both time fields on an unlocked visit with customerAskedTime restores the manual lock checkbox', () => {
  const dialog = openModal({ ...service, isRecurring: true, recurringParentId: 'fixture-parent', autoDispatchLocked: false, customerAskedTime: true });
  expect(screen.getByTestId('auto-dispatch-covered-note')).toBeInTheDocument();
  expect(screen.queryByLabelText(/Keep auto-dispatch off this visit/)).not.toBeInTheDocument();
  const [start, end] = dialog.querySelectorAll('input[type="time"]');
  fireEvent.change(start, { target: { value: '' } });
  fireEvent.change(end, { target: { value: '' } });
  expect(screen.queryByTestId('auto-dispatch-covered-note')).not.toBeInTheDocument();
  expect(screen.getByLabelText(/Keep auto-dispatch off this visit/)).not.toBeChecked();
});

it('toggling the manual lock before hiding it via "Customer asked for this time" does not write the hidden manual lock on save', async () => {
  fetch.mockImplementation(async (url) => ({ ok: true, json: async () => (String(url).endsWith('/admin/discounts') ? [] : {}) }));
  const dialog = openModal({ ...service, isRecurring: true, recurringParentId: 'fixture-parent', autoDispatchLocked: false });
  fireEvent.click(screen.getByLabelText(/Keep auto-dispatch off this visit/));
  expect(screen.getByLabelText(/Keep auto-dispatch off this visit/)).toBeChecked();
  setDate(dialog, '2035-01-03');
  fireEvent.click(screen.getByLabelText('Customer asked for this time'));
  expect(screen.getByTestId('auto-dispatch-covered-note')).toBeInTheDocument();
  expect(screen.queryByLabelText(/Keep auto-dispatch off this visit/)).not.toBeInTheDocument();
  await clickSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(savedBody()).toMatchObject({ autoDispatchLocked: false, autoDispatchLockedWas: false, customerAskedTime: true });
});

// ---- the open-times box (owner 2026-10-25) ----

const openTimesRow = (date, start, detourMinutes, technicianId, technicianName) => ({
  date, start, end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, detourMinutes,
  technicianId, technicianName, driveSource: null, rainTier: null,
});
const openTimesAnswer = (hours) => ({
  pickedDate: '2035-01-02', openTimes: { from: '2035-01-02', to: '2035-01-29' }, best: null, picked: null,
  days: [{ date: '2035-01-03', status: 'open', hours }],
});

it('open times: collapsed behind Find open times on open ($0 until tapped), and a move keeps plain Save', () => {
  bestTimesState.availability = openTimesAnswer([openTimesRow('2035-01-03', '10:00', 3, 't1', 'Fixture Tech')]);
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  expect(bestTimesState.args).toMatchObject({ enabled: false, techPick: true });
  expect(screen.queryByTestId('open-times-box')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('find-open-times-btn'));
  expect(bestTimesState.args).toMatchObject({ enabled: true, techPick: true });
  expect(screen.getByTestId('open-times-box')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('dialog', { name: 'Edit appointment' }).querySelector('input[type="date"]'), { target: { value: '2035-01-03' } });
  expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /anyway/ })).not.toBeInTheDocument();
});

it('open times: a row on another technician\'s route books that technician (tech pick)', () => {
  bestTimesState.availability = openTimesAnswer([
    openTimesRow('2035-01-03', '10:00', 3, 't2', 'Second Fixture'),
    openTimesRow('2035-01-03', '11:00', 9, 't1', 'Fixture Tech'),
  ]);
  const assigned = { ...service, technicianId: 't1' };
  render(<EditServiceModal service={assigned} technicians={[{ id: 't1', name: 'Fixture Tech' }, { id: 't2', name: 'Second Fixture' }]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByDisplayValue('Fixture Tech')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('find-open-times-btn'));
  fireEvent.click(screen.getAllByTestId('open-time-row')[0]);
  expect(screen.getByDisplayValue('Second Fixture')).toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: 'Edit appointment' }).querySelector('input[type="date"]')).toHaveValue('2035-01-03');
  expect(writes()).toHaveLength(0);
});

it('formats raw database statuses like on_site as human labels in the Edit header', () => {
  render(<EditServiceModal service={{ ...service, status: 'on_site' }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.getByTestId('edit-appointment-status')).toHaveTextContent('On site');
  expect(screen.queryByText('on_site')).not.toBeInTheDocument();
});

const repeatsSelectOf = (dialog) => [...dialog.querySelectorAll('select')].find((el) => [...el.options].some((o) => o.value === 'quarterly'));

it('a lawn rounds series shows and keeps its own pattern in the Repeats select', () => {
  const dialog = openModal({ ...service, isRecurring: true, recurringPattern: 'lawn_rounds_9' });
  const select = repeatsSelectOf(dialog);
  expect(select).toHaveValue('lawn_rounds_9');
  expect([...select.options].find((o) => o.value === 'lawn_rounds_9')).toHaveTextContent('Lawn rounds (9 a year)');
});

it('the lawn rounds option is not offered to any other series', () => {
  const dialog = openModal({ ...service, isRecurring: true, recurringPattern: 'quarterly' });
  const select = repeatsSelectOf(dialog);
  expect(select).toHaveValue('quarterly');
  expect([...select.options].some((o) => o.value === 'lawn_rounds_9')).toBe(false);
});

// GATE_TECH_SHIFT_HOURS (D4): the Edit form shows the shift line of the picked slot.
it('shows the shift line of the picked slot, and nothing without one', () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  expect(screen.queryByTestId('slot-shift-warning')).not.toBeInTheDocument();
  cleanup();
  slotCheckState.shiftWarning = "Synthetic Tech's shift is 8:00 AM to 5:00 PM. This visit is outside those hours.";
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  expect(screen.getByTestId('slot-shift-warning')).toHaveTextContent("Synthetic Tech's shift is 8:00 AM to 5:00 PM. This visit is outside those hours.");
});

it('jumps to the matching phone editor section without saving or losing focus', async () => {
  vi.stubGlobal('innerWidth', 320);
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  const nav = screen.getByRole('navigation', { name: 'Appointment sections' });
  for (const [tab, heading] of [['Time', 'Date and time'], ['Notes', 'Notes'], ['Address', 'Location'], ['Services', 'Services and items']]) {
    fireEvent.click(within(nav).getByRole('button', { name: tab }));
    expect(screen.getByRole('heading', { name: heading })).toHaveFocus();
  }
  expect(writes()).toHaveLength(0);
});

it('texts the setup link only after approval for the same appointment', async () => {
  fetch.mockImplementation(async (url, options) => ({
    ok: true, json: async () => url.endsWith('/card-request')
      ? (options?.method === 'POST' ? { action: 'sent' } : { enabled: true }) : {},
  }));
  const editor = (id) => <EditServiceModal service={{ ...service, id }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />;
  const view = render(editor('first'));
  const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'Text card / Auto Pay link' }));
  await open();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Card setup' })).toBeNull();
  await open();
  view.rerender(editor('second'));
  expect(screen.queryByRole('dialog', { name: 'Card setup' })).toBeNull();
  await open();
  expect(writes()).toHaveLength(0);
  const send = screen.getByRole('button', { name: 'Text link' });
  fireEvent.click(send);
  fireEvent.click(send);
  await screen.findByText('Secure card link texted');
  expect(writes()).toHaveLength(1);
  expect(writes()[0][0]).toMatch(/schedule\/second\/card-request$/);
});

it('keeps the failed text notice after a successful cancellation closes the editor', async () => {
  fetch.mockImplementation(async (url) => ({
    ok: true, json: async () => url.endsWith('/status') ? { notificationSent: false, notificationError: 'Synthetic failure' } : {},
  }));
  const onSaved = vi.fn();
  render(<Harness onSaved={onSaved} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit visit' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel appointment' }));
  const confirmation = screen.getByRole('dialog', { name: 'Cancel appointment' });
  fireEvent.click(within(confirmation).getByRole('button', { name: 'Cancel appointment' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(saveNotice.shown).toEqual(['Appointment cancelled, but the text failed: Synthetic failure']);
});

it.each([false, true])('retries only the saved duration after explicit approval (retry %s)', async (retry) => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  onTestFinished(() => localStorage.removeItem('waves_admin_user'));
  let patches = 0;
  fetch.mockImplementation(async (url) => {
    if (url.endsWith('/time-on-site')) {
      patches += 1;
      return { ok: true, json: async () => ({ costingUpdated: patches > 1 }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  const onSaved = vi.fn();
  render(<EditServiceModal service={{ ...service, status: 'completed', actualDuration: 47 }}
    technicians={[]} onClose={vi.fn()} onSaved={onSaved} />);
  fireEvent.change(screen.getByPlaceholderText('Not recorded'), { target: { value: '37' } });
  await clickSave();
  await waitFor(() => expect(patches).toBeGreaterThan(0));
  expect(patches).toBe(1);
  const dialog = await screen.findByRole('dialog', { name: 'Refresh job costs?' });
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: retry ? 'Retry refresh' : 'Skip' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(patches).toBe(retry ? 2 : 1);
  expect(writes().filter(([url]) => url.endsWith('/update-details'))).toHaveLength(1);
});

it('shows two different addresses in the editor, and tells the page when the address changed', async () => {
  const home = { line1: '418 Oak St', line2: '', city: 'Bradenton', zip: '34205' };
  const address_notice = {
    kind: 'differs', heading: 'Two different addresses', message: 'On this visit: 418 Oak St.\nHeard on the Dec 23 call: 412 Oak St.', cardId: 'card-1', callId: 'call-1',
    selected: home, edit: 'file', actions: ['keep', 'change'], choices: { keep: '418 Oak St', change: '412 Oak St', address: { ...home, line1: '412 Oak St' }, ready: true, homeId: null },
  };
  fetch.mockImplementation(async (input) => {
    const url = String(input);
    const body = url.includes('/admin/triage?') ? { address_notice } : url.endsWith('/address-change') ? { from: home, visits: [], under_way: [] }
      : url.endsWith('/address-pick') ? { ok: true, moved: [], left: [] } : {};
    return { ok: true, status: 200, json: async () => body };
  });
  const onAddressChanged = vi.fn();
  render(<EditServiceModal service={{ ...service, address: '418 Oak St, Bradenton, FL 34205' }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} onAddressChanged={onAddressChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Change to 412 Oak St' }));
  await screen.findByText('No booked visits to move.');
  fireEvent.click(screen.getByRole('button', { name: 'Save address' }));
  await waitFor(() => expect(onAddressChanged).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('dialog', { name: 'Edit appointment' })).toBeInTheDocument();
});
