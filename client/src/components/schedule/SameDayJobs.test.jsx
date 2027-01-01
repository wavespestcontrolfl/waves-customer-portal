// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SameDayJobs from './SameDayJobs';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const reply = (body, ok = true) => ({ ok, status: ok ? 200 : 409, json: async () => body });
const serve = (...replies) => vi.stubGlobal('fetch', vi.fn(async () => replies.shift()));
const job = (over) => ({ id: 'a', start: '08:00', title: '12 Palm Ave', sub: 'Quarterly Pest Control', price: 108, ownInvoice: null, done: false, linked: true, canChange: true, ...over });
const b = { id: 'b', start: '09:00', title: '48 Shell St', price: 100.8 };
const c = { id: 'c', start: '14:00', title: '305 Gulf Rd', price: 109.8, linked: false };
const two = { stamp: 's1', jobs: [job({ done: true }), job(b), job(c)], count: 2, total: 208.8 };
const three = { jobs: [job({ done: true }), job(b), job({ ...c, linked: true })], count: 3, total: 318.6 };

it('shows each job, what shares the invoice, and links another job with one tap', async () => {
  serve(reply({ box: two }), reply({ box: three }));
  const onChanged = vi.fn();
  render(<SameDayJobs visitId="a" onChanged={onChanged} />);
  expect(await screen.findByText('8 AM · 12 Palm Ave')).toBeInTheDocument();
  expect(screen.getByText('One invoice, 2 jobs')).toBeInTheDocument();
  expect(screen.getByText('$208.80')).toBeInTheDocument();
  expect(screen.getAllByText('Done')).toHaveLength(1);
  expect(screen.queryByText('Linked')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Link 305 Gulf Rd' }));
  expect(await screen.findByText('One invoice, 3 jobs')).toBeInTheDocument();
  expect(screen.getByText('$318.60')).toBeInTheDocument();
  expect(fetch.mock.calls[1][0]).toContain('/admin/schedule/a/same-day-jobs');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ jobId: 'c', linked: true, stamp: 's1' });
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it('a technician sees the jobs without buttons, and a job on its own invoice says why instead of a price', async () => {
  serve(reply({ box: { ...two, jobs: [job({ canChange: false }), job({ ...b, canChange: false }), job({ ...c, canChange: false, price: null, ownInvoice: 'Annual prepay' })] } }));
  render(<SameDayJobs visitId="a" />);
  expect(await screen.findByText('Quarterly Pest Control · Annual prepay')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getAllByText('Linked')).toHaveLength(2);
});

it('a prepaid pair has Unlink on each job and says how it bills; it tells the billing card of no shared invoice', async () => {
  const prepaid = { price: null, ownInvoice: 'Annual prepay' };
  serve(reply({ box: { stamp: 's1', jobs: [job(prepaid), job({ ...b, ...prepaid })], count: 0, total: 0, visit: { count: 2, bills: 'Prepaid' } } }));
  const onLinkedJobs = vi.fn();
  render(<SameDayJobs visitId="a" onLinkedJobs={onLinkedJobs} />);
  expect(await screen.findByText('Linked, 2 jobs')).toBeInTheDocument();
  expect(screen.getByText('Prepaid')).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: /^Unlink / })).toHaveLength(2);
  expect(screen.queryByText(/One invoice/)).toBeNull();
  expect(onLinkedJobs.mock.calls.flat()).toEqual([0]);
});

it('when only some of the linked jobs share the invoice, the others say they are billed separately', async () => {
  const jobs = [job({ sharesInvoice: true }), job({ ...b, sharesInvoice: true }), job({ ...c, linked: true, sharesInvoice: false })];
  serve(reply({ box: { ...two, jobs, visit: { count: 3, bills: null } } }));
  render(<SameDayJobs visitId="a" />);
  expect(await screen.findByText('Quarterly Pest Control · $109.80 · Billed separately')).toBeInTheDocument();
  expect(screen.getAllByText(/Billed separately/)).toHaveLength(1);
});

it('one job that day shows no box; a refused change says so and shows the list as it is now', async () => {
  serve(reply({ box: null }));
  const { container, unmount } = render(<SameDayJobs visitId="a" />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(container).toBeEmptyDOMElement();
  unmount();
  serve(reply({ box: two }), reply({ error: 'These jobs changed. Check the list and try again.' }, false), reply({ box: three }));
  render(<SameDayJobs visitId="a" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Unlink 48 Shell St' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('These jobs changed. Check the list and try again.');
  expect(await screen.findByText('One invoice, 3 jobs')).toBeInTheDocument();
});

it('Send says what goes out, to whom, the amount and what is left, and sends only after the second tap', async () => {
  const send = { jobs: ['12 Palm Ave', '48 Shell St'], left: ['305 Gulf Rd'], invoices: 1, total: 208.8, to: 'Pat Sample', autopay: true, drafts: 0 };
  serve(reply({ box: { ...three, stamp: 's2', send } }), reply({ box: { ...two, send: null } }));
  render(<SameDayJobs visitId="a" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent('Send 2 finished jobs?');
  expect(question).toHaveTextContent(/Pat Sample gets the reports and one invoice \(\$208\.80\) now for:\s*12 Palm Ave\s*48 Shell St/);
  expect(question).toHaveTextContent('Auto Pay may charge the card on file.');
  expect(question).toHaveTextContent(/Not finished, billed later:\s*305 Gulf Rd/);
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Send' })).toBeNull());
  expect(fetch.mock.calls[1][0]).toContain('/admin/schedule/a/same-day-jobs/send');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ stamp: 's2' });
});

it('Send promises no invoice when nothing is owed', async () => {
  serve(reply({ box: { ...three, stamp: 's2', send: { jobs: ['12 Palm Ave', '48 Shell St'], left: ['305 Gulf Rd'], invoices: 0, total: 0, to: 'Pat Sample', autopay: false, drafts: 0 } } }));
  render(<SameDayJobs visitId="a" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent(/Pat Sample gets the reports now for:\s*12 Palm Ave/);
  expect(question).not.toHaveTextContent(/one invoice|\$|Auto Pay/);
});

it('Send of a waiting finish text names only the text: no bill waits with it', async () => {
  serve(reply({ box: { ...three, stamp: 's2', send: { textOnly: true, jobs: ['Lawn Care'], left: ['Pest Control'], to: 'Pat Sample' } } }));
  render(<SameDayJobs visitId="a" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent(/Pat Sample gets the finish text for:\s*Lawn Care\s*Not finished:\s*Pest Control/);
  expect(question).not.toHaveTextContent(/invoice|billed|\$|Auto Pay/);
});

it('Send says the invoice stays a draft when no text can carry it', async () => {
  serve(reply({ box: { ...three, stamp: 's2', send: { jobs: ['12 Palm Ave', '48 Shell St'], left: ['305 Gulf Rd'], invoices: 1, total: 208.8, to: 'Pat Sample', autopay: false, drafts: 1 } } }));
  render(<SameDayJobs visitId="a" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent('Pat Sample gets the reports now for:');
  expect(question).toHaveTextContent('No text goes out, so the invoice ($208.80) stays a draft for you to send.');
});

it('Send says which part of several invoices no text will carry', async () => {
  serve(reply({ box: { ...three, stamp: 's2', send: { jobs: ['12 Palm Ave', '48 Shell St'], left: ['305 Gulf Rd'], invoices: 2, total: 208.8, to: 'Pat Sample', autopay: false, drafts: 1 } } }));
  render(<SameDayJobs visitId="a" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent('Pat Sample gets the reports and one invoice now for:');
  expect(question).toHaveTextContent('1 more invoice stays a draft for you to send: no text was asked for. All 2 invoices: $208.80.');
});

it('a linked job left on another day: its day, and Bring here after a question', async () => {
  const pest = { id: 'p', title: 'Pest Control', day: '2035-01-18' };
  serve(reply({ box: { jobs: [], count: 0, behind: [{ ...pest, bring: { day: '2035-01-15', start: '10:00', end: '11:00', from: '09:00' } }] } }), reply({ box: two, notes: ['The text could not be sent.'] }));
  render(<SameDayJobs visitId="a" />);
  expect(await screen.findByText('Booked Thu, Jan 18')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Bring Pest Control here' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent('Pest Control moves to Mon, Jan 15, 10 AM. The customer gets a text.');
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(within(question).getByRole('button', { name: 'Bring here' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The text could not be sent.');
  expect(fetch.mock.calls[1][0]).toContain('/admin/schedule/a/same-day-jobs/bring');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ jobId: 'p', day: '2035-01-15', start: '10:00' });
  cleanup();
  serve(reply({ box: { jobs: [], count: 0, behind: [pest] } }));
  render(<SameDayJobs visitId="a" />);
  expect(await screen.findByText('Booked Thu, Jan 18')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});
