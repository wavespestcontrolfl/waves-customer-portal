// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { adminFetch, matchMedia } = vi.hoisted(() => {
  const media = (query) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} });
  globalThis.matchMedia = media;
  return { adminFetch: vi.fn(), matchMedia: media };
});
vi.mock('../../utils/admin-fetch', async (original) => ({ ...await original(), adminFetch }));
const { notice } = vi.hoisted(() => ({ notice: vi.fn() }));
vi.mock('./ScheduleSaveNotice', () => ({ showScheduleSaveNotice: notice }));
import VisitCorrectionSheet from './VisitCorrectionSheet';

const VISIT = { id: 'v-1', status: 'completed', serviceType: 'Quarterly Pest Control', timeOnSite: { minutes: 95, evidence: 'gps_measured' } };
const box = (name) => screen.getByLabelText(name);
const save = () => screen.getByRole('button', { name: 'Save' });
const sent = () => adminFetch.mock.calls.filter(([, options]) => options?.method).map(([path, { body }]) => [path, JSON.parse(body)]);

describe('What a technician can put right on a finished visit', () => {
  let onSaved;
  let onClose;
  beforeEach(async () => {
    window.matchMedia = matchMedia;
    adminFetch.mockReset().mockImplementation(async (path, options) => (options?.method ? { success: true } : { hasRecord: true, exteriorMinutes: 60, interiorMinutes: 30, defaults: {} }));
    [onSaved, onClose] = [vi.fn(), vi.fn()];
    render(<VisitCorrectionSheet service={VISIT} onSaved={onSaved} onClose={onClose} />);
    await screen.findByLabelText('Re-entry outside (minutes)');
  });
  afterEach(cleanup);

  it('saves only what was typed over, and nothing until something is', async () => {
    expect(screen.getByText('Measured by truck GPS')).toBeInTheDocument();
    expect(save()).toBeDisabled();
    fireEvent.change(box('Time on the report (minutes)'), { target: { value: '40' } });
    fireEvent.change(box('Re-entry inside (minutes)'), { target: { value: '0' } });
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(sent()).toEqual([['/admin/dispatch/v-1/time-on-site', { minutes: 40 }], ['/admin/dispatch/v-1/reentry', { interiorMinutes: 0 }]]);
  });

  it('says what is wrong with a time, and keeps what was typed when the server refuses', async () => {
    fireEvent.change(box('Time on the report (minutes)'), { target: { value: '721' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Time must be 1–720 minutes.');
    expect(save()).toBeDisabled();
    fireEvent.change(box('Time on the report (minutes)'), { target: { value: '95' } });
    fireEvent.change(box('Re-entry outside (minutes)'), { target: { value: '10' } });
    adminFetch.mockRejectedValueOnce(new Error("Exterior re-entry can't be below 240 minutes"));
    fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent("Exterior re-entry can't be below 240 minutes");
    expect([onSaved.mock.calls.length, box('Re-entry outside (minutes)').value]).toEqual([0, '10']);
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(await screen.findByText('Discard your changes?')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says so when the visit has no report the time could change', async () => {
    adminFetch.mockResolvedValue({ success: true, recordUpdated: false });
    fireEvent.change(box('Time on the report (minutes)'), { target: { value: '40' } });
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(notice).toHaveBeenCalledWith('The time is saved on the appointment, but not on the customer report. Ask the office to correct the report.');
  });

  it('says the time is saved when only the re-entry is refused, and does not send it twice', async () => {
    fireEvent.change(box('Time on the report (minutes)'), { target: { value: '40' } });
    fireEvent.change(box('Re-entry outside (minutes)'), { target: { value: '10' } });
    adminFetch.mockImplementation(async (path) => { if (path.endsWith('/reentry')) throw new Error("Exterior re-entry can't be below 240 minutes"); return { success: true }; });
    fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent("The time is saved, the rest is not: Exterior re-entry can't be below 240 minutes");
    fireEvent.change(box('Re-entry outside (minutes)'), { target: { value: '60' } });
    expect(save()).toBeDisabled();
    // Putting the first time back is a change again.
    fireEvent.change(box('Time on the report (minutes)'), { target: { value: '95' } });
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(sent().filter(([path]) => path.endsWith('/time-on-site')).map(([, body]) => body.minutes)).toEqual([40, 95]);
  });

  it('closing after the time saved refreshes the visit', async () => {
    fireEvent.change(box('Time on the report (minutes)'), { target: { value: '40' } });
    fireEvent.change(box('Re-entry outside (minutes)'), { target: { value: '10' } });
    adminFetch.mockImplementation(async (path) => { if (path.endsWith('/reentry')) throw new Error('No'); return { success: true }; });
    fireEvent.click(save());
    await screen.findByRole('alert');
    fireEvent.change(box('Re-entry outside (minutes)'), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
  });
});
