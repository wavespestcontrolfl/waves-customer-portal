// @vitest-environment jsdom
// The Today page is gone. Every address it had still opens the right page, through the app's own routes.
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Outlet, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import App from './App';
import { etDateString } from './lib/timezone';

const login = vi.hoisted(() => ({ role: 'technician' }));
function Where() { const { pathname, search } = useLocation(); return <div data-testid="where">{pathname + search}</div>; }
vi.mock('./components/AdminLayoutV2', () => ({ default: () => <Outlet context={{ user: { id: 'staff-1', role: login.role } }} /> }));
vi.mock('./pages/admin/AdminDispatchPage', () => ({ default: Where }));
vi.mock('./pages/admin/EstimatesPageV2', () => ({ default: Where }));
vi.mock('./pages/admin/MorePage', () => ({ default: Where }));
vi.mock('./pages/admin/TimeTrackingPage', () => ({ default: Where }));

afterEach(cleanup);

const schedule = '/admin/dispatch?tab=schedule';
const stop = (id) => `${schedule}&date=${etDateString()}&appointment=${id}`;
const quote = '/admin/today/estimate?customerId=c-1&customerName=Avery%20Example';

it.each([
  ['technician', '/admin/today', schedule],
  ['technician', '/admin/today?visit=row%3Av1', stop('v1')],
  ['technician', '/admin/today?alertVisit=v2', `${stop('v2')}&alert=arrival`],
  ['technician', '/admin/today/tools', schedule],
  ['technician', '/admin/today/social-post', schedule],
  ['technician', '/admin/today/more', '/admin/more'],
  ['technician', '/admin/today/truck-check', '/admin/dispatch?tab=truck&check=1'],
  ['technician', '/admin/today/protocols', '/admin/dispatch?tab=protocols'],
  ['technician', '/admin/today/documents', '/admin/timetracking?tab=documents'],
  ['technician', quote, schedule],
  ['admin', quote, '/admin/pipeline?tab=new&customerId=c-1&customerName=Avery+Example'],
])('for a %s, %s opens %s', async (role, from, to) => {
  login.role = role;
  window.history.replaceState(null, '', from);
  render(<App />);
  expect((await screen.findByTestId('where', {}, { timeout: 5000 })).textContent).toBe(to);
});
