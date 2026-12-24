// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import './AutonomousContentReviewPage';
import BlogPage from './BlogPage';

// Autopilot's views are chosen in the Blog header, so it is tested inside the Blog page.
const Autopilot = () => <MemoryRouter initialEntries={['/admin/blog?tab=autopilot']}><BlogPage /></MemoryRouter>;

let revision;
function item(id = 'blog-1') {
  return {
    id, action_type: id === 'other-1' ? 'refresh_existing_blog' : 'new_supporting_blog', status: 'pending_review',
    target_keyword: `Seasonal ants ${id}`, skip_reason: 'astro_pr_pending_merge',
    run: { id: `run-${revision}`, gate_summary: { quality_ok: true, uniqueness_ok: true, topic_ok: false,
      topic_findings: [{ code: 'TOPIC_ENTITY_OWNED', message: 'Another article owns this topic.' }] } },
    draft: { title: 'Seasonal ants', body_preview: `Draft revision ${revision}`, body: `Full draft revision ${revision}` },
    // Mirrors the server: an engine-managed blog row offers no decisions;
    // other lanes carry their usual review actions.
    review_actions: id === 'other-1'
      ? { can_approve_named_competitor: true, can_requeue: true, can_dismiss: true }
      : { can_approve_named_competitor: false, can_requeue: false, can_dismiss: false },
  };
}
beforeEach(() => {
  revision = 1;
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    let data = { items: [], counts: {}, totals: {} };
    if (url.includes('/autonomous/review?')) {
      const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'));
      data = { items: offset ? [item('blog-51')] : Array.from({ length: 50 }, (_, i) => item(`blog-${i + 1}`)),
        counts: { pending_review: 51 }, total: 51 };
      if (url.includes('actionType=other')) data = { items: [item('other-1')], counts: { pending_review: 1 }, total: 1 };
    } else if (url.includes('/autonomous/review/')) data = { item: item(url.split('/').at(-1)) };
    return { ok: true, json: async () => data };
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
async function resumeRefresh() {
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
  });
}

describe('autonomous blog monitor', () => {
  it('shows failed topic checks and offers no human publishing decisions', async () => {
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    expect(screen.getAllByText('Needs fix')).toHaveLength(50);
    expect(screen.getByText(/Another article owns this topic/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve & publish' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Requeue' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Publish PR' })).toBeNull();
  });
  it('preserves non-blog recovery in Review while keeping blog controls absent', async () => {
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByRole('button', { name: 'Requeue' });
    fireEvent.click(screen.getByRole('button', { name: 'Requeue' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, opts]) => url.includes('/other-1/decision') && opts.method === 'POST' && JSON.parse(opts.body).decision === 'requeue')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Content' }));
    await screen.findByText('1–50 of 51');
    expect(screen.queryByRole('button', { name: 'Requeue' })).toBeNull();
  });
  it('an interrupted blog approval offers Dismiss only, and submits it', async () => {
    const hold = (id) => ({ ...item(id), skip_reason: 'named_competitor_publish_interrupted',
      review_actions: { can_requeue: false, can_dismiss: true, can_approve_named_competitor: false } });
    fetch.mockImplementation(async (url, opts) => {
      let data = { items: [], counts: {}, totals: {} };
      if (opts?.method === 'POST') data = { item: { ...hold('blog-1'), status: 'skipped', review_actions: {} } };
      else if (url.includes('/autonomous/review?')) data = { items: [hold('blog-1')], counts: { pending_review: 1 }, total: 1 };
      else if (url.includes('/autonomous/review/')) data = { item: hold('blog-1') };
      return { ok: true, json: async () => data };
    });
    render(<Autopilot />);
    await screen.findByText(/may already be on GitHub/);
    expect(screen.queryByRole('button', { name: 'Requeue' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve & publish' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, opts]) => url.includes('/blog-1/decision') && opts?.method === 'POST' && JSON.parse(opts.body).decision === 'dismiss')).toBe(true));
  });
  it('a blog that never published says so, offers Dismiss only, and submits it (Codex #6486 r1)', async () => {
    const parked = (id) => ({ ...item(id), skip_reason: 'attempts_exhausted',
      review_actions: { can_requeue: false, can_dismiss: true, can_approve_named_competitor: false, never_published: true } });
    fetch.mockImplementation(async (url, opts) => {
      let data = { items: [], counts: {}, totals: {} };
      if (opts?.method === 'POST') data = { item: { ...parked('blog-2'), status: 'skipped', review_actions: {} } };
      else if (url.includes('/autonomous/review?')) data = { items: [parked('blog-2')], counts: { pending_review: 1 }, total: 1 };
      else if (url.includes('/autonomous/review/')) data = { item: parked('blog-2') };
      return { ok: true, json: async () => data };
    });
    render(<Autopilot />);
    await screen.findByText(/never published/);
    expect(screen.queryByText(/may already be on GitHub/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Requeue' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, opts]) => url.includes('/blog-2/decision') && opts?.method === 'POST' && JSON.parse(opts.body).decision === 'dismiss')).toBe(true));
  });
  it('refreshes the selected detail even when its opportunity id is unchanged', async () => {
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    revision = 2;
    await resumeRefresh();
    expect(screen.getByText('Full draft revision 2')).toBeTruthy();
    expect(screen.queryByText('Full draft revision 1')).toBeNull();
  });
  it('reaches older activity and resets pagination when filtering', async () => {
    render(<Autopilot />);
    await screen.findByText('1–50 of 51');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('51–51 of 51');
    fireEvent.change(screen.getByRole('combobox', { name: 'Activity status' }), { target: { value: 'skipped' } });
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('status=skipped&limit=50&offset=0'))).toBe(true));
  });
});


describe('Autopilot views', () => {
  it('offers the review decisions in order and sends the one chosen for the run on screen', async () => {
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByRole('button', { name: 'Approve & publish' });
    const decisions = screen.getByRole('group', { name: 'Review decisions' });
    expect([...decisions.querySelectorAll('button')].map((node) => node.textContent)).toEqual(['Requeue', 'Approve & publish', 'Dismiss']);
    expect(fetch.mock.calls.some(([, opts]) => opts?.method === 'POST')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Approve & publish' }));
    await waitFor(() => expect(fetch.mock.calls.some(([, opts]) => opts?.method === 'POST')).toBe(true));
    const sent = fetch.mock.calls.filter(([url, opts]) => opts?.method === 'POST' && url.includes('/decision'));
    expect(sent.map(([, opts]) => JSON.parse(opts.body))).toEqual([{ decision: 'approve_named_competitor', note: '', run_id: 'run-1' }]);
  });

  it('asks for each view only with that view’s own filters', async () => {
    render(<Autopilot />);
    await screen.findByText('1–50 of 51');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('51–51 of 51');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByRole('button', { name: 'Requeue' });
    const queries = fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('actionType=other'));
    expect(queries).toEqual([expect.stringContaining('status=pending_review&limit=50&offset=0&actionType=other')]);
  });
});

describe('empty values', () => {
  it('leaves out what a run does not have instead of showing a dash', async () => {
    const original = fetch.getMockImplementation();
    const bare = { id: 'bare', action_type: 'refresh_existing_blog', status: 'pending', run: null, draft: {}, review_actions: {} };
    fetch.mockImplementation(async (url, opts) => {
      let data;
      if (url.includes('/review?')) data = { items: [bare], total: 1 };
      else if (url.includes('/review/')) data = { item: bare };
      return data ? { ok: true, json: async () => data } : original(url, opts);
    });
    const { container } = render(<Autopilot />);
    await screen.findByText('Untitled run');
    expect(screen.getByText('not scored')).toBeTruthy();
    expect(container.textContent).not.toMatch(/—|Keyword|Score \d/);
  });
});

describe('review regressions', () => {
  it('clears content notes on selection changes but preserves them on refresh', async () => {
    const original = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => url.includes('actionType=other')
      ? { ok: true, json: async () => ({ items: [item('other-1'), { ...item('other-2'), action_type: 'refresh_existing_blog' }], total: 2 }) }
      : original(url, opts));
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    const note = await screen.findByLabelText('Reviewer note (optional)');
    fireEvent.change(note, { target: { value: 'First record note' } });
    note.blur();
    revision = 2;
    await resumeRefresh();
    expect(screen.getByText('Full draft revision 2')).toBeTruthy();
    expect(screen.getByLabelText('Reviewer note (optional)').value).toBe('First record note');
    fireEvent.click(screen.getByText('Seasonal ants other-2'));
    await waitFor(() => expect(screen.queryByDisplayValue('First record note')).toBeNull());
  });

  it.each([
    [{ quality_ok: false, quality_score: null, uniqueness_ok: true }, {}, 'In review'],
    [{ quality_ok: true, uniqueness_ok: true, soft_failures: ['Check wording'] }, { ok: true }, 'Soft flags'],
    [{ quality_ok: false, quality_score: 20 }, { ok: false }, 'Needs fix'],
  ])('distinguishes incomplete, soft, and failed gate results', async (summary, quality, label) => {
    const record = item();
    record.run.gate_summary = summary;
    record.run.quality_gate_result = quality;
    fetch.mockImplementation(async url => ({ ok: true, json: async () => url.includes('/review?')
      ? { items: [record], total: 1 } : url.includes('/review/') ? { item: record } : { items: [] } }));
    const { container } = render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    expect(screen.getByText(label)).toBeTruthy();
    expect(container.querySelectorAll('.lucide-triangle-alert, .lucide-alert-triangle').length).toBe(label === 'Needs fix' ? 1 : 0);
  });

  it('lets a slow list response finish before polling again', async () => {
    const original = fetch.getMockImplementation();
    let finish;
    fetch.mockImplementation((url, opts) => url.includes('/review?')
      ? new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => ({ items: [item()], total: 1 }) }); })
      : original(url, opts));
    render(<Autopilot />);
    await resumeRefresh();
    await resumeRefresh();
    expect(fetch.mock.calls.filter(([url]) => url.includes('/review?'))).toHaveLength(1);
    await act(async () => { finish(); });
    expect(screen.getByText('Full draft revision 1')).toBeTruthy();
    await resumeRefresh();
    expect(fetch.mock.calls.filter(([url]) => url.includes('/review?'))).toHaveLength(2);
  });
});

describe('activity observability', () => {
  it.each([['Impact', '/autonomous/impact']])('preserves %s errors during background blog polling', async (tab, endpoint) => {
    const original = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => url.includes(endpoint)
      ? Promise.reject(new Error(`${tab} unavailable`)) : original(url, opts));
    render(<Autopilot />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: tab, exact: true }));
    expect(screen.getByText(`${tab} unavailable`)).toBeTruthy();
    await resumeRefresh();
    expect(fetch.mock.calls.filter(([url]) => url.includes('/review?')).length).toBeGreaterThan(1);
    expect(screen.getByText(`${tab} unavailable`)).toBeTruthy();
  });

  it('shows lifecycle status on every activity card independently of gate state', async () => {
    const statuses = ['pending', 'claimed', 'pending_review', 'done', 'skipped'];
    const records = statuses.map(status => ({ ...item(status), status, run: null }));
    const original = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => url.includes('/review?')
      ? Promise.resolve({ ok: true, json: async () => ({ items: records, total: 5 }) }) : original(url, opts));
    render(<Autopilot />);
    await screen.findByRole('button', { name: /Seasonal ants pending Queued/ });
    for (const [index, label] of ['Queued', 'Running', 'Processing / held', 'Completed', 'Skipped'].entries()) {
      expect(screen.getByRole('button', { name: new RegExp(`Seasonal ants ${statuses[index]} `) }).textContent).toContain(label);
    }
  });
});

describe('failed activity queries', () => {
  it.each(['page', 'status', 'lane'])('clears old cards and detail after a failed %s request', async (change) => {
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    const original = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => url.includes('/review?')
      ? Promise.reject(new Error('Activity unavailable')) : original(url, opts));
    if (change === 'page') fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    if (change === 'status') fireEvent.change(screen.getByRole('combobox', { name: 'Activity status' }), { target: { value: 'skipped' } });
    if (change === 'lane') fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByText('Activity unavailable');
    expect(screen.queryByText('Seasonal ants blog-1')).toBeNull();
    expect(screen.queryByText('Full draft revision 1')).toBeNull();
    expect(screen.getByText('0–0 of 0')).toBeTruthy();
    // One page shows no pager; past the first page, Next stays but is off.
    expect(screen.queryByRole('button', { name: 'Next' })?.disabled ?? 'absent').toBe(change === 'page' ? true : 'absent');
    expect(screen.queryByRole('button', { name: 'Requeue' })).toBeNull();
  });
});

describe('background refresh boundaries', () => {
  it('keeps a failed decision visible after successful list polling', async () => {
    const original = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => opts?.method === 'POST'
      ? Promise.reject(new Error('Decision failed')) : original(url, opts));
    render(<Autopilot />);
    await act(async () => {});
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Requeue' })); });
    expect(screen.getByText('Decision failed')).toBeTruthy();
    revision = 2;
    await resumeRefresh();
    expect(screen.getByText('Full draft revision 2')).toBeTruthy();
    expect(screen.getByText('Decision failed')).toBeTruthy();
  });

  it('can filter expired activity', async () => {
    render(<Autopilot />);
    await screen.findByText('1–50 of 51');
    fireEvent.change(screen.getByRole('combobox', { name: 'Activity status' }), { target: { value: 'expired' } });
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('status=expired&limit=50&offset=0'))).toBe(true));
  });

  it('closes vanished selection on polling without opening another run', async () => {
    const original = fetch.getMockImplementation();
    let vanished = false;
    fetch.mockImplementation((url, opts) => vanished && url.includes('/review?')
      ? Promise.resolve({ ok: true, json: async () => ({ items: [item('blog-2')], total: 1 }) }) : original(url, opts));
    render(<Autopilot />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: /Seasonal ants blog-1 / }));
    vanished = true;
    await resumeRefresh();
    expect(screen.queryByText('Full draft revision 1')).toBeNull();
    expect(screen.getByText('Select a run to see its status.')).toBeTruthy();
    await resumeRefresh();
    expect(screen.getByText('Select a run to see its status.')).toBeTruthy();
  });
});

describe('slow and failed detail refresh', () => {
  it('lets a slow selected detail finish while list polling continues', async () => {
    const original = fetch.getMockImplementation();
    let finish;
    fetch.mockImplementation((url, opts) => url.endsWith('/review/blog-1')
      ? new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => ({ item: item() }) }); }) : original(url, opts));
    render(<Autopilot />);
    await act(async () => {});
    await resumeRefresh();
    await resumeRefresh();
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/review/blog-1'))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url.includes('/review?')).length).toBeGreaterThan(1);
    await act(async () => { finish(); });
    expect(screen.getByText('Full draft revision 1')).toBeTruthy();
    await resumeRefresh();
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/review/blog-1'))).toHaveLength(2);
  });

  it('preserves selected content and unsaved notes after a background list failure', async () => {
    render(<Autopilot />);
    await act(async () => {});
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); });
    fireEvent.change(screen.getByLabelText('Reviewer note (optional)'), { target: { value: 'Keep this note' } });
    screen.getByLabelText('Reviewer note (optional)').blur();
    const original = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => url.includes('/review?')
      ? Promise.reject(new Error('Poll failed')) : original(url, opts));
    await resumeRefresh();
    expect(screen.getByText('Poll failed')).toBeTruthy();
    expect(screen.getByText('Full draft revision 1')).toBeTruthy();
    expect(screen.getByLabelText('Reviewer note (optional)').value).toBe('Keep this note');
  });

  it('a failed query clears the run, and with it the refusal shown beside its buttons', async () => {
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByRole('button', { name: 'Requeue' });
    const original = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => opts?.method === 'POST'
      ? Promise.reject(new Error('Decision failed')) : original(url, opts));
    fireEvent.click(screen.getByRole('button', { name: 'Requeue' }));
    await screen.findByText('Decision failed');
    fetch.mockImplementation((url, opts) => url.includes('/review?')
      ? Promise.reject(new Error('Query failed')) : original(url, opts));
    fireEvent.change(screen.getByRole('combobox', { name: 'Activity status' }), { target: { value: 'expired' } });
    await screen.findByText('Query failed');
    expect(screen.queryByText('Full draft revision 1')).toBeNull();
    expect(screen.queryByText('Decision failed')).toBeNull();
  });
});

describe('navigation and background loading', () => {
  it('does not refresh an old lane when its decision finishes after navigation', async () => {
    const original = fetch.getMockImplementation();
    let finish;
    fetch.mockImplementation((url, opts) => opts?.method === 'POST'
      ? new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => ({ item: item('other-1') }) }); }) : original(url, opts));
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByRole('button', { name: 'Requeue' });
    fireEvent.click(screen.getByRole('button', { name: 'Requeue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Content' }));
    await screen.findByText('1–50 of 51');
    const count = fetch.mock.calls.filter(([url]) => url.includes('actionType=other')).length;
    await act(async () => { finish(); });
    expect(fetch.mock.calls.filter(([url]) => url.includes('actionType=other'))).toHaveLength(count);
    expect(screen.getByText('1–50 of 51')).toBeTruthy();
    expect(screen.queryByText('Seasonal ants other-1')).toBeNull();
  });

  it('keeps loaded cards visible and selectable while a background poll is pending', async () => {
    render(<Autopilot />);
    await act(async () => {});
    const original = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => url.includes('/review?') ? new Promise(() => {}) : original(url, opts));
    await resumeRefresh();
    const row = screen.getByRole('button', { name: /Seasonal ants blog-2 / });
    expect(row.disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Next' }).disabled).toBe(false);
    await act(async () => { fireEvent.click(row); });
    expect(screen.getByText('Full draft revision 1')).toBeTruthy();
  });
});

describe('3916 follow-ups', () => {
  it.each(['filter', 'page'])('disables decisions while a foreground %s query is pending', async (query) => {
    const original = fetch.getMockImplementation();
    let release;
    fetch.mockImplementation(async (url, opts) => {
      if (url.includes('actionType=other')) {
        const params = new URL(url, 'http://localhost').searchParams;
        if (params.get('offset') === '50' || params.get('status') === 'all') {
          return new Promise(resolve => { release = resolve; });
        }
        return { ok: true, json: async () => ({ items: [item('other-1')], total: 51 }) };
      }
      return original(url, opts);
    });
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByLabelText('Reviewer note (optional)');
    if (query === 'page') fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    else fireEvent.change(screen.getByRole('combobox', { name: 'Activity status' }), { target: { value: 'all' } });
    await waitFor(() => expect(release).toBeTypeOf('function'));
    for (const name of ['Requeue', 'Approve & publish', 'Dismiss']) {
      const button = screen.getByRole('button', { name });
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(fetch.mock.calls.some(([, opts]) => opts?.method === 'POST')).toBe(false);
    await act(async () => release({ ok: true, json: async () => ({ items: [item('other-1')], total: 51 }) }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Dismiss' }).disabled).toBe(false));
  });

  it('keeps full detail and unsaved notes visible during a slow same-record poll', async () => {
    const original = fetch.getMockImplementation();
    let release;
    let hold = false;
    fetch.mockImplementation(async (url, opts) => {
      if (hold && url.endsWith('/review/other-1')) return new Promise(resolve => { release = resolve; });
      const response = await original(url, opts);
      if (url.includes('actionType=other')) return { ok: true, json: async () => ({
        items: [{ ...item('other-1'), draft: { body_preview: 'Abbreviated list preview' } }], total: 1,
      }) };
      return response;
    });
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Review' })));
    expect(screen.getByText('Full draft revision 1')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Reviewer note (optional)'), { target: { value: 'Keep this note' } });
    screen.getByLabelText('Reviewer note (optional)').blur();
    hold = true;
    await resumeRefresh();
    expect(release).toBeTypeOf('function');
    expect(screen.getByText('Full draft revision 1')).toBeTruthy();
    expect(screen.queryByText('Abbreviated list preview')).toBeNull();
    expect(screen.getByDisplayValue('Keep this note')).toBeTruthy();
    revision = 2;
    await act(async () => release({ ok: true, json: async () => ({ item: item('other-1') }) }));
    expect(screen.getByText('Full draft revision 2')).toBeTruthy();
    expect(screen.getByDisplayValue('Keep this note')).toBeTruthy();
  });

  it('treats clicking the active tab as a no-op for review notes and queries', async () => {
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByLabelText('Reviewer note (optional)');
    fireEvent.change(screen.getByLabelText('Reviewer note (optional)'), { target: { value: 'Unsaved review' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Activity status' }), { target: { value: 'all' } });
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
    await screen.findByText('Full draft revision 1');
    const calls = fetch.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(screen.getByDisplayValue('Unsaved review')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Activity status' }).value).toBe('all');
    expect(screen.getByText('Full draft revision 1')).toBeTruthy();
    expect(fetch.mock.calls.length).toBe(calls);
  });
});

describe('answers beside the decision buttons', () => {
  const hold = (id) => ({ ...item(id), skip_reason: 'named_competitor_publish_interrupted',
    review_actions: { can_requeue: false, can_dismiss: true, can_approve_named_competitor: false } });
  const holdFetch = (ids) => async (url, opts) => {
    if (opts?.method === 'POST') return { ok: false, status: 409, statusText: 'Conflict', clone() { return this; }, json: async () => ({ error: 'This run changed. Reload and decide again.' }) };
    let data = { items: [], counts: {}, totals: {} };
    if (url.includes('/autonomous/review?')) data = { items: ids.map(hold), total: ids.length };
    else if (url.includes('/autonomous/review/')) data = { item: hold(url.split('/').at(-1)) };
    return { ok: true, json: async () => data };
  };

  it('a refused Dismiss on Content says why, inside the same group as the button', async () => {
    fetch.mockImplementation(holdFetch(['blog-1']));
    render(<Autopilot />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    const refusal = await screen.findByRole('alert');
    expect(refusal.textContent).toBe('This run changed. Reload and decide again.');
    expect(refusal.parentElement.contains(screen.getByRole('button', { name: 'Dismiss' }))).toBe(true);
    // It is not a failed read: no Retry is offered for it.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a refusal stays with its own run: another run does not show it, reopening the run does', async () => {
    fetch.mockImplementation(holdFetch(['blog-1', 'blog-2']));
    render(<Autopilot />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: /Seasonal ants blog-2 / }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /Seasonal ants blog-1 / }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('a refusal that arrives after another run was opened is not shown on that run', async () => {
    const reads = holdFetch(['blog-1', 'blog-2']);
    let refuse;
    fetch.mockImplementation((url, opts) => opts?.method === 'POST'
      ? new Promise((_, reject) => { refuse = () => reject(new Error('Too late')); }) : reads(url, opts));
    render(<Autopilot />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(refuse).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: /Seasonal ants blog-2 / }));
    await act(async () => refuse());
    expect(screen.getByRole('button', { name: /Seasonal ants blog-2 / }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Seasonal ants blog-1 / }));
    expect((await screen.findByRole('alert')).textContent).toBe('Too late');
  });
});

describe('retired Links view', () => {
  it('is not offered and its endpoint is not read', async () => {
    render(<Autopilot />);
    await screen.findByText('Full draft revision 1');
    expect(within(screen.getByRole('navigation', { name: 'Autopilot view' })).getAllByRole('button').map((node) => node.textContent)).toEqual(['Content', 'Review', 'Impact']);
    await resumeRefresh();
    expect(fetch.mock.calls.some(([url]) => String(url).includes('internal-links'))).toBe(false);
  });
});
