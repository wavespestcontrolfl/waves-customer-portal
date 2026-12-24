// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ScheduleAppointmentNoteField, useSyncedAppointmentNote } from './ScheduleAppointmentNoteField';

function Note({ service }) {
  const { note, setNote, noteDirty } = useSyncedAppointmentNote(service);
  return (
    <>
      <ScheduleAppointmentNoteField aria-label="Note" value={note} service={service} onChange={setNote} />
      <output>{noteDirty ? 'Unsaved' : 'Saved'}</output>
    </>
  );
}
const type = (value) => fireEvent.change(screen.getByLabelText('Note'), { target: { value } });

afterEach(cleanup);

it('keeps what is typed the moment the note appears', async () => {
  const box = document.body.appendChild(document.createElement('div'));
  const root = createRoot(box);
  // Outside act, the field is on screen before React runs its effects, as in the app.
  const wasAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const shown = new Promise((resolve) => {
      const seen = new MutationObserver(() => { seen.disconnect(); resolve(); });
      seen.observe(box, { childList: true });
    });
    root.render(<Note service={{ id: 'a', notes: 'Old' }} />);
    await shown;
    type('Gate code changed');
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = wasAct;
  }
  try {
    await act(async () => {});
    expect(screen.getByLabelText('Note')).toHaveValue('Gate code changed');
    expect(screen.getByText('Unsaved')).toBeInTheDocument();
  } finally {
    act(() => root.unmount());
    box.remove();
  }
});

it('follows another visit, and a note saved elsewhere', () => {
  const { rerender } = render(<Note service={{ id: 'a', notes: 'Old' }} />);
  type('Typed');
  rerender(<Note service={{ id: 'a', notes: 'Old' }} />);
  expect(screen.getByLabelText('Note')).toHaveValue('Typed');
  rerender(<Note service={{ id: 'a', notes: 'From the office' }} />);
  expect(screen.getByLabelText('Note')).toHaveValue('From the office');
  type('Typed again');
  rerender(<Note service={{ id: 'b', notes: 'From the office' }} />);
  expect(screen.getByLabelText('Note')).toHaveValue('From the office');
});
