// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
