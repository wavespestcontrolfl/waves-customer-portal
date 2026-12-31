// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LeadsSection } from './quotes/leads-test-kit';

vi.mock('../../components/admin/customer360/CustomerSmsPanel', () => ({ useCustomerSms: () => vi.fn(), CustomerSmsProvider: ({ children }) => children }));

const lead = { id: 'lead-a', first_name: 'Sam', last_name: 'Sample', status: 'new', phone: '+12025550123', service_interest: 'Mosquito', first_contact_at: new Date().toISOString() };
const detail = {
  activities: [{ id: 'a1', activity_type: 'ai_triage', created_at: '2026-12-20T15:00:00Z', description: 'Form sent', metadata: { suggestedReply: 'Thanks for writing.' } }],
  calls: [{ id: 'c1', direction: 'inbound', created_at: '2026-12-20T15:00:00Z' }],
};
const owed = { commitments: [{ id: 'p1', party: 'waves', description: 'Send a price', updated_at: 'x', call_started_at: '2026-12-20T15:00:00Z' }] };
let answer;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_kept_room', JSON.stringify(Object.fromEntries(['calls', 'history', 'reply', 'owed'].map((part, i) => [`wide|lead-${part}|lead-a`, 101 + i]))));
  const held = [];
  answer = (status = 200) => act(async () => { held.splice(0).forEach(([body, resolve]) => resolve({ ok: status === 200, status, json: async () => (status === 200 ? body : { error: 'boom' }) })); });
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url);
    if (path.includes('/admin/leads?')) return Promise.resolve({ ok: true, status: 200, json: async () => ({ leads: [lead], total: 1 }) });
    if (path.includes('/commitments/open')) return new Promise((resolve) => held.push([owed, resolve]));
    if (/\/admin\/leads\/lead-a(\?|$)/.test(path)) return new Promise((resolve) => held.push([detail, resolve]));
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const rooms = () => [...document.querySelectorAll('[style*="min-height"]')].map((each) => each.style.minHeight).sort();
const open = async () => {
  render(<MemoryRouter initialEntries={['/admin/pipeline']}><LeadsSection /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Sam Sample' }));
};

it('keeps the room of the calls, history, reply and promises of a person until they are read', async () => {
  await open();
  expect(rooms()).toEqual(['101px', '102px', '103px', '104px']);
  await answer();
  expect(screen.getByText('Form sent')).toBeInTheDocument();
  expect(screen.getByText('Calls')).toBeInTheDocument();
  expect(screen.getByText('Thanks for writing.')).toBeInTheDocument();
  expect(screen.getByText(/Send a price/)).toBeInTheDocument();
  expect(rooms()).toEqual([]);
});

it('lets the room go when they cannot be read, and says so', async () => {
  await open();
  await answer(500);
  expect(screen.getByText(/History failed to load/)).toBeInTheDocument();
  expect(rooms()).toEqual([]);
});
