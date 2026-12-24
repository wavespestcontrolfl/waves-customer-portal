// @vitest-environment jsdom
// Every one-screen Complete sheet shows Call, Text, Email and Details in the admin shell (owner
// 2026-12-23): the schedule row has the phone and no email, so the email comes from the customer
// record. Full form is in the header only for rodent trapping, whose trap map is on that form.
import React from 'react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminPortalShellContext } from './fieldPortal';
import FastCompleteAssessmentSheet from './FastCompleteAssessmentSheet';
import FastCompleteTreeShrubSheet from './FastCompleteTreeShrubSheet';
import FastCompleteLawnReserviceSheet from './FastCompleteLawnReserviceSheet';
import FastCompleteTermiteTreatmentSheet from './FastCompleteTermiteTreatmentSheet';
import FastCompleteTermiteInspectionSheet from './FastCompleteTermiteInspectionSheet';
import FastCompleteRodentTrappingSheet from './FastCompleteRodentTrappingSheet';
import FastCompleteMosquitoSheet from './FastCompleteMosquitoSheet';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const SERVICE = { id: 'svc-1', customerName: 'Pat Example', serviceType: 'Example Service', customerPhone: '+19415550124', routedCustomerId: 'cust-1' };

async function request(path) {
  if (path === '/admin/customers/cust-1') return { customer: { phone: '+19415550124', email: 'pat@example.com' } };
  if (path.endsWith('/outcome')) throw Object.assign(new Error('No outcome recorded for that visit'), { status: 404 });
  if (path.endsWith('/fast-context')) {
    return {
      eligible: true, reason: null, products: [], methods: [], areas: [],
      service: { id: 'svc-1', customerId: 'cust-1', customerName: 'Pat Example', serviceType: 'Example Service', status: 'confirmed' },
    };
  }
  return {};
}

test.each([
  ['assessment', FastCompleteAssessmentSheet, false],
  ['tree & shrub', FastCompleteTreeShrubSheet, false],
  ['lawn re-service', FastCompleteLawnReserviceSheet, false],
  ['termite treatment', FastCompleteTermiteTreatmentSheet, false],
  ['termite inspection', FastCompleteTermiteInspectionSheet, false],
  ['mosquito', FastCompleteMosquitoSheet, false],
  ['rodent trapping', FastCompleteRodentTrappingSheet, true],
])('%s: Call, Text, Email, Details', async (_label, Sheet, fullForm) => {
  render(
    <MemoryRouter>
      <Routes>
        <Route element={<Outlet context={{ user: { id: 'staff-1', role: 'admin' } }} />}>
          <Route index element={(
            <AdminPortalShellContext.Provider value="admin-shell-v2">
              <Sheet service={SERVICE} request={request} onClose={() => {}} onFullForm={() => {}} onViewDetails={() => {}} />
            </AdminPortalShellContext.Provider>
          )} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('button', { name: 'Email pat@example.com' });
  const row = within(screen.getByRole('group', { name: 'Contact customer' }));
  expect(row.getByText('Call')).toBeTruthy();
  expect(row.getByRole('link', { name: 'Text' })).toBeTruthy();
  expect(row.getByRole('button', { name: 'Details' })).toBeTruthy();
  expect(screen.queryAllByRole('button', { name: 'Full form' })).toHaveLength(fullForm ? 1 : 0);
});
