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
  pictures: { 'Suspend SC': 'data:image/webp;base64,AA' },
  services: [
    { key: 'lawn', visits: [month('Mar', [row('Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', 'Pre-emergent. Mature, dense lawns only', '0.5 fl oz')]), month('Dec', [row('Velista', 'Large patch', '0.5 to 0.7 oz', { how: ['Only the patches on file'], stop: ['A third time in a row'] })])] },
    { key: 'pest', visits: [{ key: 'Regular', sections: [{ title: 'Per gallon', rows: [row('Suspend SC', 'Foundation', '0.4 fl oz')] }] }] },
  ],
};
const pair = (productBId, productBName, verdict, reason, more) => ({ productAId: 'velista', productBId, productBName, verdict, reason, jarTestRequired: verdict === 'ok', entries: [{ verdict, reason }], ...more });
const ABOUT = { id: 'velista', sprayed: true, worksOn: ['Large patch', 'Dollar spot'], pairs: [
  pair('gravex', 'Gravex 20 EW', 'ok', 'Both labels allow it.'),
  pair('arena', 'Arena 50 WDG', 'unknown', 'No rule on file. Read both labels; jar test first.'),
  pair('suprado', 'Suprado Insecticide', 'caution', 'Watering clash: water in Suprado Insecticide, but keep Velista off the water until it dries.', { jarTestRequired: true, entries: [{ verdict: 'caution', reason: 'Watering clash: water in Suprado Insecticide, but keep Velista off the water until it dries.' }, { verdict: 'ok', reason: 'Both labels allow it.' }] }),
  pair('tetrino', 'Tetrino Insecticide', 'never', 'Apply Tetrino alone.', { jarTestRequired: true }),
] };
const Header = ({ secondarySections, onSecondaryChange }) => <nav>{secondarySections.map(({ key, label }) => <button key={key} type="button" onClick={() => onSecondaryChange(key)}>{label}</button>)}</nav>;
const Address = () => <output>{useLocation().search}</output>;
const show = (search = '') => render(<MemoryRouter initialEntries={[`/admin/dispatch?tab=program${search}`]}><ProgramPage renderHubHeader={(own) => <Header {...own} />} /><Address /></MemoryRouter>);

afterEach(() => { cleanup(); vi.useRealTimers(); });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-29T17:00:00Z'), toFake: ['Date'] });
  _resetAdminReadCacheForTests();
  adminFetch.mockReset().mockImplementation(async (path) => ({ ok: true, json: async () => (path.includes('/by-month/product') ? ABOUT : PROGRAM) }));
});

it('opens on this month, and a tap on another month shows it and keeps it in the address', async () => {
  show();
  expect(await screen.findByText('Velista')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Dec' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(screen.getByRole('tab', { name: 'Mar' }));
  expect(screen.getByText('Quali-Pro Dithiopyr 2EW (or Dimension 2EW)')).toBeInTheDocument();
  expect(screen.getByText('Pre-emergent. Mature, dense lawns only')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('month=Mar');
  expect(adminFetch).toHaveBeenCalledTimes(1);
});

it('a service with no months opens on its first visit, with the cheaper generic named first', async () => {
  show('&month=Mar');
  await screen.findByText('Quali-Pro Dithiopyr 2EW (or Dimension 2EW)');
  fireEvent.click(screen.getByRole('button', { name: 'Pest' }));
  expect(screen.getByRole('tab', { name: 'Regular' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(screen.getByText('Adjourn SC (or Suspend SC)'));
  expect(await screen.findByText('0.4 fl oz per gallon')).toBeInTheDocument();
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
  expect(await screen.findByText('Adjourn SC (or Suspend SC)')).toBeInTheDocument();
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

it('a product says what it works on and what of its visit may share the tank, the strictest first', async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Velista/ }));
  const sheet = within(await screen.findByRole('dialog', { name: 'Velista' }));
  expect(within(await sheet.findByRole('region', { name: 'Works on' })).getByText('Large patch, Dollar spot')).toBeInTheDocument();
  const mix = within(sheet.getByRole('region', { name: 'Mix with' }));
  expect(mix.getAllByRole('listitem').slice(1).map((line) => line.textContent)).toEqual([
    'TetrinoNeverApply Tetrino alone.',
    'SupradoCautionWatering clash: water in Suprado Insecticide, but keep Velista off the water until it dries.Jar test first.',
    'ArenaNo rule', 'Gravex 20 EWYes, jar test',
  ]);
  expect(adminFetch).toHaveBeenCalledWith('/admin/protocols/by-month/product?service=lawn&visit=Dec&name=Velista', expect.anything());
});

it('a bait has no tank, and a failed answer never reads as fine to mix', async () => {
  adminFetch.mockImplementation(async (path) => (path.includes('/by-month/product') ? { ok: false, status: 500 } : { ok: true, json: async () => PROGRAM }));
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Velista/ }));
  expect(await screen.findByText('Could not load what it works on and mixes with.')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Mix with' })).toBeNull();
  adminFetch.mockImplementation(async () => ({ ok: true, json: async () => ({ id: 'bait', worksOn: ['Mole crickets'], sprayed: false, pairs: [] }) }));
  fireEvent.click(screen.getByRole('button', { name: /retry/i }));
  expect(await screen.findByText('Mole crickets')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Mix with' })).toBeNull();
});

it('a spray with nothing else on its visit still has the list to check it with', async () => {
  adminFetch.mockImplementation(async (url) => ({ ok: true, json: async () => (/by-month\/product/.test(url) ? { ...ABOUT, pairs: [] } : PROGRAM) }));
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Velista/ }));
  expect(await screen.findByRole('combobox', { name: 'Mix with' })).toBeInTheDocument();
});
