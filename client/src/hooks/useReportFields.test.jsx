// @vitest-environment jsdom
// The fields each report type asks for load apart from the report itself. A report opened without
// them looks finished: it shows no findings and gives no reason. Every screen that opens a report
// says so instead, and offers the load again.
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../lib/adminReadCache';
import { ReportFieldsFailed, useReportFields } from './useReportFields';

const types = { wdo_inspection: { label: 'WDO Inspection' } };
const reply = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });
const NOTICE = 'Could not load the report fields.';
let answer;
let asked;

// A screen that opens a report: it names the fields it holds, and shows the notice when it holds none.
function Screen({ startOpen = true, card = false }) {
  const [open, setOpen] = useState(startOpen);
  const fields = useReportFields(open);
  return <div>
    <button onClick={() => setOpen(true)}>Open report</button>
    <ReportFieldsFailed fields={fields} card={card} />
    <p>Fields: {Object.keys(fields.registry || {}).join(', ') || 'none'}</p>
  </div>;
}

beforeEach(() => {
  _resetAdminReadCacheForTests();
  localStorage.setItem('waves_admin_token', 'synthetic-token');
  asked = 0;
  answer = () => reply({ types });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (!String(url).endsWith('/admin/projects/types')) throw new Error(`unexpected request: ${url}`);
    asked += 1;
    return answer();
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

test('a refused load says the report fields did not load, and Try again brings them', async () => {
  answer = () => reply({ error: 'down' }, 503);
  render(<Screen />);
  expect(await screen.findByRole('alert')).toHaveTextContent(NOTICE);
  expect(screen.getByText('Fields: none')).toBeInTheDocument();

  answer = () => reply({ types });
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Fields: wdo_inspection')).toBeInTheDocument();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

test.each([
  ['never reached the server', () => { throw new TypeError('Failed to fetch'); }],
  ['came back without the fields', () => reply({})],
  ['came back with an empty list of fields', () => reply({ types: {} })],
  ['came back as something other than JSON', () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } })],
])('a load that %s says so too', async (_how, failing) => {
  answer = failing;
  render(<Screen />);
  expect(await screen.findByRole('alert')).toHaveTextContent(NOTICE);
  expect(screen.getByText('Fields: none')).toBeInTheDocument();
});

test('nothing is asked until a report is open', async () => {
  render(<Screen startOpen={false} />);
  await act(async () => {});
  expect(asked).toBe(0);
  expect(screen.queryByText(NOTICE)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Open report' }));
  expect(await screen.findByText('Fields: wdo_inspection')).toBeInTheDocument();
  expect(asked).toBe(1);
});

test('fields loaded a moment ago show at once on the next screen, and a failed refresh stays quiet', async () => {
  render(<Screen />);
  await screen.findByText('Fields: wdo_inspection');
  cleanup();

  answer = () => reply({ error: 'down' }, 503);
  render(<Screen />);
  expect(screen.getByText('Fields: wdo_inspection')).toBeInTheDocument();
  await waitFor(() => expect(asked).toBe(2));
  await act(async () => {});
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(screen.getByText('Fields: wdo_inspection')).toBeInTheDocument();
});

test("over Today's report overlay the notice stands on its own card with a full-size button", async () => {
  answer = () => reply({ error: 'down' }, 503);
  render(<Screen card />);
  const notice = await screen.findByRole('alert');
  expect(notice.closest('.ui-card')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Try again' })).toHaveClass('ui-control-touch');
});
