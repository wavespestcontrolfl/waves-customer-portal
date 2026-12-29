// @vitest-environment jsdom
// Contract rule 28: the Blog list, Social charts, Knowledge health, Company facts and Chart of accounts open again on their
// last rows, locked until the server answers.
import '@testing-library/jest-dom/vitest';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ChartOfAccountsTab from './accounting/ChartOfAccountsTab';
import PostList from './blog/PostList';
import { HealthCheck } from './knowledge/KnowledgeReader';
import CompanyFactsTab from './knowledge-base/company-facts/CompanyFactsTab';
import SocialAnalytics from './social/SocialAnalytics';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('./knowledge-base/company-facts/FactCard', () => ({ default: ({ fact }) => <p>{fact.topic}</p> }));

const ANSWERS = {
  '/admin/content/blog': { posts: [{ id: 'p1', title: 'Synthetic post' }], total: 1 },
  '/admin/social-media/analytics': { byPlatform: { gbp: { total: 5, success: 5 } }, summary: {} },
  '/admin/knowledge/health': { healthScore: 90, issues: [], gaps: [{ question: 'Synthetic question', count: 2 }] },
  '/admin/company-facts': { facts: [{ id: 'f1', topic: 'Synthetic fact', text_sha256: 'x' }], viewer: { ownerActions: true } },
  '/admin/company-facts/preview': { lines: 'Synthetic line', leftOut: [] },
  '/admin/accounting/accounts': { accounts: [{ id: 'c1', name: 'Synthetic account', code: '1000', account_type: 'asset', line_count: 1, debit_cents: 100, credit_cents: 0 }] },
};
let waiting; // reads held back, or null to answer at once
let failing;
let asked;
const answerAll = async () => {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => { const held = waiting || []; waiting = null; held.forEach((go) => go()); });
  }
};
beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  failing = false;
  asked = [];
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.stubGlobal('fetch', vi.fn((input) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api', '');
    asked.push(path);
    const answer = new Response(JSON.stringify(failing ? { error: 'down' } : ANSWERS[path] || {}), { status: failing ? 503 : 200, headers: { 'Content-Type': 'application/json' } });
    return waiting ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

function Facts() {
  const [status, setStatus] = useState('approved');
  return <CompanyFactsTab showFeedback={() => {}} status={status} onStatus={setStatus} headerRef={useRef(null)} leaveGuardRef={useRef(null)} />;
}
const PAGES = {
  blog: [<PostList status="draft" onSelectPost={() => {}} place={null} onPlace={() => {}} />, 'Synthetic post'],
  social: [<SocialAnalytics />, '5 posted'],
  health: [<HealthCheck />, 'Synthetic question'],
  facts: [<Facts />, 'Synthetic fact'],
  accounts: [<ChartOfAccountsTab />, 'Synthetic account'],
};
const mount = (name) => render(<MemoryRouter>{PAGES[name][0]}</MemoryRouter>);

it.each(Object.keys(PAGES))('%s opens again on its last rows, locked until the server answers', async (name) => {
  const row = PAGES[name][1];
  waiting = [];
  mount(name);
  expect(screen.getAllByText(/^Loading .+…$/)[0]).toBeInTheDocument();
  await answerAll();
  expect((await screen.findByText(row)).closest('[data-held]')).toBeNull();

  cleanup();
  waiting = [];
  mount(name);
  expect(screen.getByText(row).closest('[data-held]')).not.toBeNull();
  expect(screen.queryByText(/^Loading/)).toBeNull();
  await answerAll();
  await waitFor(() => expect(screen.getByText(row).closest('[data-held]')).toBeNull());
});

it('the preview of the facts is read once, with the list and not after it', async () => {
  waiting = [];
  mount('facts');
  await act(async () => {});
  expect(asked.sort()).toEqual(['/admin/company-facts', '/admin/company-facts/preview']);
  await answerAll();
  await screen.findByText('Synthetic line');
  expect(asked).toHaveLength(2);
});

it('accounts from last time go when the read fails, and Retry brings the answer', async () => {
  mount('accounts');
  await screen.findByText('Synthetic account');
  cleanup();
  failing = true;
  mount('accounts');
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(screen.queryByText('Synthetic account')).toBeNull();
  failing = false;
  fireEvent.click(retry);
  expect((await screen.findByText('Synthetic account')).closest('[data-held]')).toBeNull();
});
