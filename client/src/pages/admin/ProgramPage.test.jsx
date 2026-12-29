// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import ProgramPage from './ProgramPage';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../lib/adminFetch', () => ({ adminFetch }));

const row = (name, note, value, more) => ({ name, note, value, ...more });
const month = (key, rows) => ({ key, sections: [{ title: 'Whole lawn, per 1,000 sq ft', rows }] });
const PROGRAM = {
  pictures: { 'Taurus SC': 'data:image/webp;base64,AA' },
  services: [
    { key: 'lawn', visits: [month('Mar', [row('Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', 'Pre-emergent. Mature, dense lawns only', '0.5 fl oz')]), month('Dec', [row('Velista', 'Large patch', '0.5 to 0.7 oz', { how: ['Only the patches on file'], stop: ['A third time in a row'] })])] },
    { key: 'pest', visits: [{ key: 'Regular', sections: [{ title: 'Per gallon', rows: [row('Taurus SC', 'Foundation', '0.4 fl oz')] }] }] },
  ],
};
const Header = ({ secondarySections, onSecondaryChange }) => <nav>{secondarySections.map(({ key, label }) => <button key={key} type="button" onClick={() => onSecondaryChange(key)}>{label}</button>)}</nav>;
const Address = () => <output>{useLocation().search}</output>;
const show = (search = '') => render(<MemoryRouter initialEntries={[`/admin/dispatch?tab=program${search}`]}><ProgramPage renderHubHeader={(own) => <Header {...own} />} /><Address /></MemoryRouter>);

afterEach(() => { cleanup(); vi.useRealTimers(); });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-29T17:00:00Z'), toFake: ['Date'] });
  _resetAdminReadCacheForTests();
  adminFetch.mockReset().mockResolvedValue({ ok: true, json: async () => PROGRAM });
});

it('opens on this month, and a tap on another month shows it and keeps it in the address', async () => {
  show();
  expect(await screen.findByText('Velista')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Dec' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(screen.getByRole('tab', { name: 'Mar' }));
  expect(screen.getByText('Dimension 2EW')).toBeInTheDocument();
  expect(screen.getByText('Pre-emergent. Mature, dense lawns only')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('month=Mar');
  expect(adminFetch).toHaveBeenCalledTimes(1);
});

it('a service with no months opens on its first visit, with the cheaper generic named first', async () => {
  show('&month=Mar');
  await screen.findByText('Dimension 2EW');
  fireEvent.click(screen.getByRole('button', { name: 'Pest' }));
  expect(screen.getByRole('tab', { name: 'Regular' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByText('Navigator SC (or Taurus)')).toBeInTheDocument();
});

it('a product opens with its rules and closes with the X', async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Velista/ }));
  const sheet = within(await screen.findByRole('dialog', { name: 'Velista' }));
  expect(sheet.getByText('0.5 to 0.7 oz per 1,000 sq ft')).toBeInTheDocument();
  expect(within(sheet.getByRole('region', { name: 'Do not use' })).getByText('A third time in a row')).toBeInTheDocument();
  expect(sheet.queryByRole('region', { name: 'Limits' })).toBeNull();
  fireEvent.click(sheet.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('a product measured two ways shows both, the amount per gallon first', async () => {
  const dipel = row('DiPel PRO DF', 'Caterpillars', '0.08 to 0.16 oz', { amount: ['0.2 to 0.7 oz of product per 1,000 sq ft treated'] });
  adminFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ pictures: {}, services: [{ key: 'trees', visits: [{ key: 'Dec', sections: [{ title: 'If found, per gallon', rows: [dipel] }] }] }] }) });
  show('&view=trees');
  fireEvent.click(await screen.findByRole('button', { name: /DiPel/ }));
  const amount = within(await screen.findByRole('region', { name: 'Amount' }));
  expect(amount.getAllByRole('listitem').map((line) => line.textContent)).toEqual(['0.08 to 0.16 oz per gallon', '0.2 to 0.7 oz of product per 1,000 sq ft treated']);
});

it('a service whose program is off is left out, and the next one opens', async () => {
  adminFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ...PROGRAM, services: PROGRAM.services.slice(1) }) });
  show();
  expect(await screen.findByText('Navigator SC (or Taurus)')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Lawn' })).toBeNull();
});

it('a failed read says so, keeps the service names and can be tried again', async () => {
  adminFetch.mockResolvedValueOnce({ ok: false, status: 500 });
  show();
  expect(await screen.findByText('Could not load Program.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Lawn' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /retry/i }));
  expect(await screen.findByText('Velista')).toBeInTheDocument();
  expect(screen.queryByText('Could not load Program.')).toBeNull();
});
