// @vitest-environment jsdom
// Contract rule 28 on Messages: Calls and Text templates keep their search while they load, and open again on their last
// rows, locked until the server answers. A last copy dials nobody and opens no text to edit.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import CallLogTabV2 from './CallLogTabV2';
import { SmsTemplatesTabV2 } from './CommunicationsTabsV2';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

const NAME = 'Alex Sample';
const CALL = { id: 'c1', first_name: NAME, from_phone: '+19415550100', direction: 'inbound', answered_by: 'human', created_at: '2026-12-02T15:00:00Z' };
const TEXT = { id: 7, template_key: 'sample', name: NAME, category: 'visits', body: 'Hello', is_active: true };
let answers;
let waiting; // reads held back, or null to answer at once
const answerAll = () => act(async () => { const held = waiting; waiting = null; held.forEach((go) => go()); });

beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  answers = { '/ai/admin/calls': { calls: [CALL] }, '/admin/sms-templates': { templates: [TEXT] } };
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('fetch', vi.fn((input) => {
    const url = new URL(String(input), 'http://localhost');
    const body = url.searchParams.has('promised') || url.searchParams.has('waiting') ? { calls: [] } : answers[url.pathname.replace('/api', '')] || {};
    const answer = { ok: true, status: 200, json: async () => body };
    return waiting ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); window.location.hash = ''; vi.unstubAllGlobals(); });

const VIEWS = [['Calls', () => <CallLogTabV2 active />], ['Text templates', () => <SmsTemplatesTabV2 />]];
const mount = (view) => render(<MemoryRouter>{view()}</MemoryRouter>);
const settle = () => act(async () => { await new Promise((go) => { setTimeout(go, 0); }); });

it.each(VIEWS)('%s keeps its search on a first load, and opens again on its last rows, locked', async (_name, view) => {
  waiting = [];
  mount(view);
  expect(screen.getByText(/^Loading .+…$/)).toBeInTheDocument();
  expect(screen.getByRole('searchbox')).toBeEnabled();
  await answerAll();
  expect((await screen.findByText(NAME)).closest('[data-held]')).toBeNull();
  await settle();

  cleanup();
  waiting = [];
  mount(view);
  expect(screen.getByText(NAME).closest('[data-held]')).not.toBeNull();
  expect(screen.getByRole('searchbox')).toBeEnabled();
  await answerAll();
  await waitFor(() => expect(screen.getByText(NAME).closest('[data-held]')).toBeNull());
});

it('Calls: the last list is only drawn, and a call that is gone leaves with the answer', async () => {
  mount(VIEWS[0][1]);
  await screen.findByText(NAME);
  await settle();
  cleanup();
  answers['/ai/admin/calls'] = { calls: [] };
  waiting = [];
  mount(VIEWS[0][1]);
  const row = screen.getByText(NAME).closest('[data-held]');
  fetch.mockClear();
  [...row.querySelectorAll('button')].forEach((button) => fireEvent.click(button));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
  await answerAll();
  await waitFor(() => expect(screen.queryByText(NAME)).not.toBeInTheDocument());
});

it('Text templates: a link opens the text the server has now, not the last copy', async () => {
  mount(VIEWS[1][1]);
  await screen.findByText(NAME);
  cleanup();
  window.location.hash = '#tab=templates&key=sample';
  answers['/admin/sms-templates'] = { templates: [{ ...TEXT, body: 'Changed words' }] };
  waiting = [];
  mount(VIEWS[1][1]);
  await settle();
  expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
  await answerAll();
  expect(await screen.findByDisplayValue('Changed words')).toBeInTheDocument();
});
