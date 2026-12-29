// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import RecruitingPage, { inviteDelivered } from './RecruitingPage';
import { buildPart2ConsentHtml } from '../../components/admin/recruiting/PrehireVettingSection';

function apiResponse(body) {
  return { ok: true, json: vi.fn(async () => body) };
}

function detailFixture(overrides = {}) {
  return {
    id: 'app-1',
    role: 'technician',
    status: 'new',
    language: 'en',
    contact_snapshot: { name: 'Jordan Lee', phone: '9415551234', email: 'jordan@example.com' },
    answers: {},
    ai_score: 80,
    ai_recommendation: 'strong',
    ai_screen: null,
    comms_history: [],
    interview_url: null,
    interview_mode: null,
    interview_at: null,
    interview_booked_at: null,
    sms_consent: false,
    created_at: '2026-09-10T12:00:00Z',
    ...overrides,
  };
}

function previewFixture(overrides = {}) {
  return {
    status: 'interview',
    sending_enabled: true,
    templated: true,
    channels: {
      sms: { available: true, to: '(941) ***-1234', reason: null },
      email: { available: true, to: 'j***@example.com', reason: null },
    },
    sms_body: "Hi Jordan, pick a time: [interview link]",
    email_subject: "Let's set up your interview with Waves",
    email_body: 'Pick a time: [interview link]',
    interview_url: null,
    offers: { held: false, draft: false, owner_only: false, stamp: '0'.repeat(32) },
    ...overrides,
  };
}

function buildFetchMock({ onPatch } = {}) {
  return vi.fn((url, options = {}) => {
    const method = options.method || 'GET';
    if (url.includes('/admin/careers?status=')) {
      return Promise.resolve(
        apiResponse({
          applications: [
            {
              id: 'app-1',
              role: 'technician',
              status: 'new',
              contact_snapshot: { name: 'Jordan Lee' },
              ai_score: 80,
              ai_recommendation: 'strong',
              created_at: '2026-09-10T12:00:00Z',
            },
          ],
          counts: { new: 1 },
        }),
      );
    }
    if (url.includes('/admin/careers/app-1/stage-preview')) {
      return Promise.resolve(apiResponse(previewFixture()));
    }
    if (url.endsWith('/admin/careers/app-1/status') && method === 'PATCH') {
      onPatch?.(JSON.parse(options.body));
      return Promise.resolve(
        apiResponse({
          application: detailFixture({ status: 'interview' }),
          sent: { sms: 'sent', email: 'sent' },
        }),
      );
    }
    if (url.endsWith('/admin/careers/app-1')) {
      return Promise.resolve(apiResponse({ application: detailFixture() }));
    }
    return Promise.resolve(apiResponse({}));
  });
}

async function openInterviewStageDialog() {
  render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
  fireEvent.click(await screen.findByText('Jordan Lee'));
  fireEvent.click(within(await screen.findByRole('group', { name: 'Move to stage' })).getByRole('button', { name: 'Interview' }));
  await screen.findByRole('heading', { name: 'Move to Interview' });
  // Preview resolves async — wait for the templated controls to appear.
  await screen.findByLabelText(/Text \(941\)/);
}

beforeEach(() => {
  _resetAdminReadCacheForTests();
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'admin-token');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('RecruitingPage — stage change dialog', () => {
  it('a stage PATCH still in flight when the detail switches applicants is discarded — it never replaces the new detail (Codex r19 P2)', async () => {
    let releasePatch;
    const slowPatch = new Promise((resolve) => { releasePatch = resolve; });
    const base = buildFetchMock();
    const fetchMock = vi.fn((url, options = {}) => {
      const method = options.method || 'GET';
      if (url.includes('/admin/careers?status=')) {
        return Promise.resolve(apiResponse({
          applications: [
            { id: 'app-1', role: 'technician', status: 'new', contact_snapshot: { name: 'Jordan Lee' }, ai_score: 80, ai_recommendation: 'strong', created_at: '2026-09-10T12:00:00Z' },
            { id: 'app-2', role: 'technician', status: 'new', contact_snapshot: { name: 'Casey Kim' }, ai_score: 70, ai_recommendation: 'maybe', created_at: '2026-09-11T12:00:00Z' },
          ],
          counts: { new: 2 },
        }));
      }
      if (url.endsWith('/admin/careers/app-1/status') && method === 'PATCH') return slowPatch;
      if (url.endsWith('/admin/careers/app-2')) {
        return Promise.resolve(apiResponse({ application: detailFixture({ id: 'app-2', contact_snapshot: { name: 'Casey Kim', phone: '9415559876', email: 'casey@example.com' } }) }));
      }
      return base(url, options);
    });
    vi.stubGlobal('fetch', fetchMock);
    await openInterviewStageDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, o]) => String(u).endsWith('/admin/careers/app-1/status') && o?.method === 'PATCH')).toBe(true));
    // the detail switches to applicant B while A's PATCH is still pending
    fireEvent.click(screen.getAllByText('Casey Kim')[0]);
    await screen.findByRole('heading', { name: 'Casey Kim' }); // B's detail title
    // A's request finally FAILS (Codex r22 P2): its error must not surface in B's context
    releasePatch({ ok: false, status: 500, json: vi.fn(async () => ({ error: 'Stage change failed for applicant A' })) });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // B is still the open detail; A's failure never rendered over it
    expect(screen.getByRole('heading', { name: 'Casey Kim' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Jordan Lee' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Stage change failed for applicant A/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Text sent/)).not.toBeInTheDocument();
    // B's own stage workflow is usable (busy was reset on the switch)
    fireEvent.click(within(await screen.findByRole('group', { name: 'Move to stage' })).getByRole('button', { name: 'Interview' }));
    expect(await screen.findByRole('heading', { name: 'Move to Interview' })).toBeInTheDocument();
  });

  it('closes and clears the stage dialog when the detail switches to another applicant while it is open', async () => {
    const base = buildFetchMock();
    const fetchMock = vi.fn((url, options = {}) => {
      if (url.includes('/admin/careers?status=')) {
        return Promise.resolve(apiResponse({
          applications: [
            { id: 'app-1', role: 'technician', status: 'new', contact_snapshot: { name: 'Jordan Lee' }, ai_score: 80, ai_recommendation: 'strong', created_at: '2026-09-10T12:00:00Z' },
            { id: 'app-2', role: 'technician', status: 'new', contact_snapshot: { name: 'Casey Kim' }, ai_score: 70, ai_recommendation: 'maybe', created_at: '2026-09-11T12:00:00Z' },
          ],
          counts: { new: 2 },
        }));
      }
      if (url.endsWith('/admin/careers/app-2')) {
        return Promise.resolve(apiResponse({ application: detailFixture({ id: 'app-2', contact_snapshot: { name: 'Casey Kim', phone: '9415559876', email: 'casey@example.com' } }) }));
      }
      return base(url, options);
    });
    vi.stubGlobal('fetch', fetchMock);
    await openInterviewStageDialog();
    // applicant A's edited body is in the form
    fireEvent.change(screen.getByLabelText(/Text \(941\)/), { target: { value: 'Hi Jordan, custom [interview link]' } });
    // the detail switches to applicant B (same path a bell deep-link takes) while the dialog is up
    fireEvent.click(screen.getAllByText('Casey Kim')[0]);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/admin/careers/app-2'))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Move to Interview' })).not.toBeInTheDocument());
    expect(screen.queryByDisplayValue('Hi Jordan, custom [interview link]')).not.toBeInTheDocument();
  });

  it('fetches the stage preview on click and PATCHes with notify for the checked channels', async () => {
    let patchedBody = null;
    const fetchMock = buildFetchMock({ onPatch: (body) => { patchedBody = body; } });
    vi.stubGlobal('fetch', fetchMock);

    await openInterviewStageDialog();

    expect(fetchMock.mock.calls.some(([url]) => url.includes('/stage-preview?status=interview'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(patchedBody).not.toBeNull());
    expect(patchedBody.status).toBe('interview');
    // bound to the stage the operator saw on the detail (audit R1)
    expect(patchedBody.expected_status).toBe('new');
    expect(patchedBody.notify).toEqual({
      sms: true,
      email: true,
      sms_body: "Hi Jordan, pick a time: [interview link]",
      email_subject: "Let's set up your interview with Waves",
      email_body: 'Pick a time: [interview link]',
    });

    expect(await screen.findByText('Text sent · Email sent')).toBeInTheDocument();
  });

  it('shows Resend link next to a booked interview time, wired to the resend flow', async () => {
    const fetchMock = vi.fn((url, options = {}) => {
      const method = options.method || 'GET';
      if (url.includes('/admin/careers?status=')) {
        return Promise.resolve(apiResponse({
          applications: [{
            id: 'app-1', role: 'technician', status: 'interview',
            contact_snapshot: { name: 'Jordan Lee' }, ai_score: 80, ai_recommendation: 'strong',
            created_at: '2026-09-10T12:00:00Z',
          }],
          counts: { interview: 1 },
        }));
      }
      if (url.includes('/admin/careers/app-1/stage-preview')) {
        return Promise.resolve(apiResponse(previewFixture()));
      }
      if (method === 'PATCH') {
        return Promise.resolve(apiResponse({
          application: detailFixture({ status: 'interview' }),
          sent: { sms: 'sent', email: 'sent' },
        }));
      }
      if (url.endsWith('/admin/careers/app-1')) {
        return Promise.resolve(apiResponse({
          application: detailFixture({
            status: 'interview',
            interview_mode: 'phone',
            interview_at: '2026-09-22T20:30:00Z',
            interview_booked_at: '2026-09-15T00:00:00Z',
            interview_url: 'https://portal.wavespestcontrol.com/careers/interview/abc',
          }),
        }));
      }
      return Promise.resolve(apiResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));

    // The booked time itself still renders...
    await screen.findByText(/Phone call/);
    // ...next to Resend link.
    const resendButton = await screen.findByRole('button', { name: 'Resend link' });
    fireEvent.click(resendButton);

    await screen.findByRole('heading', { name: 'Resend interview link' });
  });

  it('hides Resend link and Send link once the candidate has left the Interview stage', async () => {
    const fetchMock = vi.fn((url) => {
      if (url.includes('/admin/careers?status=')) {
        return Promise.resolve(apiResponse({
          applications: [{
            id: 'app-1', role: 'technician', status: 'offer',
            contact_snapshot: { name: 'Jordan Lee' }, ai_score: 80, ai_recommendation: 'strong',
            created_at: '2026-09-10T12:00:00Z',
          }],
          counts: { offer: 1 },
        }));
      }
      if (url.endsWith('/admin/careers/app-1')) {
        return Promise.resolve(apiResponse({
          application: detailFixture({
            status: 'offer',
            interview_mode: 'phone',
            interview_at: '2026-09-22T20:30:00Z',
            interview_booked_at: '2026-09-15T00:00:00Z',
            interview_url: 'https://portal.wavespestcontrol.com/careers/interview/abc',
          }),
        }));
      }
      return Promise.resolve(apiResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));

    await screen.findByText(/Phone call/);
    expect(screen.queryByRole('button', { name: 'Resend link' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send link' })).toBeNull();
  });

  it('past Interview, a link nobody booked shows no Interview block', async () => {
    const moved = detailFixture({ status: 'offer', has_interview_link: true, comms_history: [{ id: 'c1', at: '2026-09-10T15:00:00Z', stage: 'interview_invite', channel: 'sms', outcome: 'failed' }] });
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options) => (url.endsWith('/admin/careers/app-1') ? Promise.resolve(apiResponse({ application: moved })) : base(url, options))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    await screen.findByRole('heading', { name: 'Messages' });
    expect(screen.queryByRole('heading', { name: 'Interview' })).not.toBeInTheDocument();
    expect(screen.queryByText('Link not delivered')).not.toBeInTheDocument();
  });

  it('an applicant who left for Rejected with a booked time shows no Interview block: that slot was released', async () => {
    const left = detailFixture({ status: 'rejected', interview_mode: 'phone', interview_at: '2026-09-22T20:30:00Z', interview_booked_at: '2026-09-15T00:00:00Z', has_interview_link: true });
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options) => (url.endsWith('/admin/careers/app-1') ? Promise.resolve(apiResponse({ application: left })) : base(url, options))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    await screen.findByRole('heading', { name: 'Pre-hire verification' });
    expect(screen.queryByRole('heading', { name: 'Interview' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Phone call ·/)).not.toBeInTheDocument();
  });

  it('names the yellow button for what it does: Send while a message goes out, Move once nothing does', async () => {
    vi.stubGlobal('fetch', buildFetchMock());
    await openInterviewStageDialog();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Move' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Move without notifying'));
    expect(screen.getByRole('button', { name: 'Move' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('Move with every channel unticked carries no message to send', async () => {
    let patchedBody = null;
    vi.stubGlobal('fetch', buildFetchMock({ onPatch: (body) => { patchedBody = body; } }));
    await openInterviewStageDialog();
    fireEvent.click(screen.getByLabelText(/Text \(941\)/));
    fireEvent.click(screen.getByLabelText(/^Email j/));
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(patchedBody).not.toBeNull());
    expect(patchedBody.status).toBe('interview');
    expect(patchedBody).not.toHaveProperty('notify');
  });

  it('says a held invite is held until 8 AM, in plain ink, instead of calling it not delivered', async () => {
    const held = detailFixture({ status: 'interview', has_interview_link: true, comms_history: [{ id: 'c1', at: '2026-09-10T02:00:00Z', stage: 'interview_invite', channel: 'sms', outcome: 'deferred' }] });
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options) => (url.endsWith('/admin/careers/app-1') ? Promise.resolve(apiResponse({ application: held })) : base(url, options))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    expect(await screen.findByText('Link held until 8 AM')).not.toHaveClass('text-alert-fg');
    expect(screen.queryByText(/not delivered/)).not.toBeInTheDocument();
  });

  it.each([
    ['a link that reached nobody is red words beside Resend link', { has_interview_link: true, comms_history: [{ id: 'c1', at: '2026-09-10T15:00:00Z', stage: 'interview_invite', channel: 'sms', outcome: 'failed' }] }, 'Link not delivered', true, 'Resend link'],
    ['a link that went out says Link sent beside Resend link', { has_interview_link: true, comms_history: [{ id: 'c1', at: '2026-09-10T15:00:00Z', stage: 'interview_invite', channel: 'sms', outcome: 'sent' }] }, 'Link sent', false, 'Resend link'],
  ])('%s', async (_name, fields, words, red, button) => {
    const invited = detailFixture({ status: 'interview', ...fields });
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options) => (url.endsWith('/admin/careers/app-1') ? Promise.resolve(apiResponse({ application: invited })) : base(url, options))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    const line = await screen.findByText(words);
    if (red) expect(line).toHaveClass('text-alert-fg'); else expect(line).not.toHaveClass('text-alert-fg');
    expect(within(line.closest('section')).getByRole('heading', { name: 'Interview' })).toBeInTheDocument();
    expect(within(line.closest('section')).getByRole('button', { name: button })).toBeEnabled();
  });

  it('a move made without notifying shows the Interview title and Send link, with no words about it', async () => {
    const quiet = detailFixture({ status: 'interview', has_interview_link: false });
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options) => (url.endsWith('/admin/careers/app-1') ? Promise.resolve(apiResponse({ application: quiet })) : base(url, options))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    const block = (await screen.findByRole('heading', { name: 'Interview' })).closest('section');
    expect(within(block).getByRole('button', { name: 'Send link' })).toBeEnabled();
    expect(block.textContent).toBe('InterviewSend link');
  });

  it('a resend with no channel ticked moves nobody: the button says Save and keeps the note', async () => {
    let patchedBody = null;
    const linked = detailFixture({ status: 'interview', has_interview_link: true });
    const base = buildFetchMock({ onPatch: (body) => { patchedBody = body; } });
    vi.stubGlobal('fetch', vi.fn((url, options) => (url.endsWith('/admin/careers/app-1') ? Promise.resolve(apiResponse({ application: linked })) : base(url, options))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    fireEvent.click(await screen.findByRole('button', { name: 'Resend link' }));
    await screen.findByRole('heading', { name: 'Resend interview link' });
    expect(await screen.findByRole('button', { name: 'Send' })).toBeEnabled();

    fireEvent.click(screen.getByLabelText(/Text \(941\)/));
    fireEvent.click(screen.getByLabelText(/^Email j/));
    expect(screen.queryByRole('button', { name: 'Move' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Left a voicemail' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(patchedBody).not.toBeNull());
    expect(patchedBody).toMatchObject({ status: 'interview', resend: true, note: 'Left a voicemail' });
    expect(patchedBody).not.toHaveProperty('notify');
  });

  it('omits notify entirely when "Move without notifying" is checked', async () => {
    let patchedBody = null;
    const fetchMock = buildFetchMock({ onPatch: (body) => { patchedBody = body; } });
    vi.stubGlobal('fetch', fetchMock);

    await openInterviewStageDialog();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Move without notifying' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));

    await waitFor(() => expect(patchedBody).not.toBeNull());
    expect(patchedBody.status).toBe('interview');
    expect(patchedBody).not.toHaveProperty('notify');
  });
});

describe('RecruitingPage — stale stage decision (audit R1)', () => {
  it('a 409 shows the refusal and replaces the detail with the newer stage and its history', async () => {
    const conflict = {
      error: "Cannot move: the application is now 'rejected', not 'new'. Nothing was changed or sent.",
      application: detailFixture({
        status: 'rejected',
        status_history: [{ from: 'new', to: 'rejected', note: 'No license', by: 'tech-uuid-2', at: '2026-10-29T19:00:00Z' }],
      }),
    };
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url.endsWith('/admin/careers/app-1/status') && options.method === 'PATCH') {
        return Promise.resolve({ ok: false, status: 409, json: vi.fn(async () => conflict), clone: () => ({ json: async () => conflict }) });
      }
      return base(url, options);
    }));

    await openInterviewStageDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText(/now 'rejected', not 'new'/)).toBeInTheDocument();
    expect(screen.queryByText(/Text sent/)).not.toBeInTheDocument();
    // the detail under the dialog now shows the newer stage and why
    expect(within(screen.getByRole('dialog', { name: /Jordan Lee/ })).getByText('Rejected')).toBeInTheDocument();
    expect(screen.getByText('No license')).toBeInTheDocument();
    // this dialog was opened on the old stage: the move could only 409 again
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });
});

describe('RecruitingPage — stage history and notes (audit R2)', () => {
  it('shows a note saved with a stage change in the detail, and the applicant entries on reopen', async () => {
    const savedHistory = [
      { from: 'new', to: 'reviewed', note: 'Called back, strong fit', by: 'tech-uuid-1', at: '2026-10-29T19:15:00Z' },
    ];
    const base = buildFetchMock();
    const fetchMock = vi.fn((url, options = {}) => {
      if (url.includes('/admin/careers/app-1/stage-preview')) {
        return Promise.resolve(apiResponse(previewFixture({ status: 'reviewed', templated: false, sms_body: null, email_subject: null, email_body: null })));
      }
      if (url.endsWith('/admin/careers/app-1/status') && options.method === 'PATCH') {
        return Promise.resolve(apiResponse({
          application: detailFixture({ status: 'reviewed', status_history: savedHistory }),
          sent: { sms: 'not_requested', email: 'not_requested' },
        }));
      }
      return base(url, options);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    fireEvent.click(within(await screen.findByRole('group', { name: 'Move to stage' })).getByRole('button', { name: 'Reviewed' }));
    await screen.findByRole('heading', { name: 'Move to Reviewed' });
    fireEvent.change(await screen.findByLabelText('Note'), { target: { value: 'Called back, strong fit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    // A move that sent nothing closes its own dialog: no second screen to close.
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Move to Reviewed' })).not.toBeInTheDocument());

    // the detail under the stage dialog now lists the saved note
    expect(await screen.findByText('Called back, strong fit')).toBeInTheDocument();
    expect(screen.getByText(/New → Reviewed/)).toBeInTheDocument();
  });

  it('labels each entry with who made it: the applicant, the named staff member, or Staff', async () => {
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url.endsWith('/admin/careers/app-1')) {
        return Promise.resolve(apiResponse({
          application: detailFixture({
            status: 'interview',
            status_history: [
              { from: 'new', to: 'reviewed', note: null, by: 'bbbbbbbb-0000-4000-8000-000000000002', at: '2026-10-27T14:00:00Z' },
              { from: 'reviewed', to: 'interview', note: null, by: 'tech-uuid-1', by_name: 'Sam Office', at: '2026-10-28T14:00:00Z' },
              { from: 'interview', to: 'interview', note: 'Interview booked Tue Nov 3, 4:30 PM (phone)', by: 'applicant', at: '2026-10-28T16:00:00Z' },
            ],
          }),
        }));
      }
      return base(url, options);
    }));

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));

    expect(await screen.findByText('Interview booked Tue Nov 3, 4:30 PM (phone)')).toBeInTheDocument();
    expect(screen.getByText(/Interview · Applicant/)).toBeInTheDocument();
    expect(screen.getByText(/Reviewed → Interview · Sam Office/)).toBeInTheDocument();
    // A staff id with no name on file says Staff, never the raw id.
    expect(screen.getByText(/New → Reviewed · Staff/)).toBeInTheDocument();
    expect(screen.queryByText(/bbbbbbbb-/)).not.toBeInTheDocument();
  });
});

describe('RecruitingPage — queue reads (audit R3)', () => {
  function failedResponse(status, error) {
    const body = { error };
    return { ok: false, status, json: vi.fn(async () => body), clone: () => ({ json: async () => body }) };
  }

  it("a failed read for another tab shows the error with Try again, never the previous tab's cards", async () => {
    let rejectedFails = true;
    const base = buildFetchMock();
    const fetchMock = vi.fn((url, options = {}) => {
      if (url.includes('/admin/careers?status=rejected')) {
        return Promise.resolve(rejectedFails
          ? failedResponse(503, 'Failed to load applications')
          : apiResponse({ applications: [], counts: { new: 1 } }));
      }
      return base(url, options);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    expect(await screen.findByText('Jordan Lee')).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Application status' })).getByRole('button', { name: /Rejected/ }));

    expect(await screen.findByText('Failed to load applications')).toBeInTheDocument();
    expect(screen.queryByText('Jordan Lee')).not.toBeInTheDocument();

    // The stage has nobody in it: once the read works the error goes and nothing takes its place.
    rejectedFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('Failed to load applications')).not.toBeInTheDocument());
    expect(screen.queryByText('Jordan Lee')).not.toBeInTheDocument();
    expect(screen.queryByText(/No .*applications/)).not.toBeInTheDocument();
  });

  it('a failed first read shows the error, not an empty queue', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(failedResponse(503, 'Failed to load applications'))));

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);

    expect(await screen.findByText('Failed to load applications')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('RecruitingPage — stage dialog field labels (audit R4)', () => {
  it('names the text and email editors by channel', async () => {
    vi.stubGlobal('fetch', buildFetchMock());

    await openInterviewStageDialog();

    expect(screen.getByLabelText('Text message')).toHaveValue('Hi Jordan, pick a time: [interview link]');
    expect(screen.getByLabelText('Subject')).toHaveValue("Let's set up your interview with Waves");
    expect(screen.getByLabelText('Email message')).toHaveValue('Pick a time: [interview link]');
    expect(screen.getByLabelText('Note')).toHaveValue('');
  });
});

describe('RecruitingPage — the detail says what was stored, in plain words', () => {
  function openDetailWith(overrides) {
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url.endsWith('/admin/careers/app-1')) {
        return Promise.resolve(apiResponse({ application: detailFixture(overrides) }));
      }
      return base(url, options);
    }));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    return screen.findByText('Jordan Lee').then((card) => fireEvent.click(card));
  }

  it('labels the essential-functions answer as what the applicant can do, so a Yes never reads as "has limitations"', async () => {
    await openDetailWith({ answers: { physical_limitations: 'Yes (with or without reasonable accommodation)' } });

    expect(await screen.findByText('Yes (with or without reasonable accommodation)')).toBeInTheDocument();
    expect(screen.getByText('Can do the physical work (50 lb, ladders, attics, crawl spaces)')).toBeInTheDocument();
    expect(screen.queryByText(/limitations/i)).not.toBeInTheDocument();
  });

  it('an applicant with no AI screen shows the title and Screen, with no words about it', async () => {
    await openDetailWith({ ai_screen: null, ai_score: null, ai_recommendation: null });
    const block = (await screen.findByRole('heading', { name: 'AI screen' })).closest('section');
    expect(within(block).getByRole('button', { name: 'Screen' })).toBeEnabled();
    expect(block.textContent).toBe('AI screenScreen');
  });

  it('marks a text that failed or was blocked in red, and no other message', async () => {
    await openDetailWith({
      comms_history: [
        { id: 'm-1', at: '2026-11-05T17:53:22Z', stage: 'interview_invite', channel: 'sms', outcome: 'failed' },
        { id: 'm-2', at: '2026-11-05T17:54:00Z', stage: 'application_received', channel: 'email', outcome: 'blocked' },
        { id: 'm-3', at: '2026-11-05T17:55:00Z', stage: 'owner_reply', channel: 'sms', outcome: 'sent', body: 'See you at 2' },
      ],
    });
    expect(await screen.findByText(/· Text · Interview invite · failed$/)).toHaveClass('text-alert-fg');
    expect(screen.getByText(/· Email · Application received · blocked$/)).toHaveClass('text-alert-fg');
    expect(screen.getByText(/M · Office text$/)).not.toHaveClass('text-alert-fg');
  });

  it('names a held text, one in flight and one the stage change stopped in plain words, never the stored word', async () => {
    await openDetailWith({
      comms_history: [
        { id: 'm-1', at: '2026-11-05T17:53:22Z', stage: 'interview_invite', channel: 'sms', outcome: 'deferred' },
        { id: 'm-2', at: '2026-11-05T17:54:00Z', stage: 'interview_invite', channel: 'email', outcome: 'stale' },
        { id: 'm-3', at: '2026-11-05T17:55:00Z', stage: 'owner_reply', channel: 'sms', outcome: 'handoff' },
        { id: 'm-4', at: '2026-11-05T17:56:00Z', stage: 'offer_sent', channel: 'sms', outcome: 'uncertain' },
      ],
    });
    expect(await screen.findByText(/· Text · Interview invite · held$/)).not.toHaveClass('text-alert-fg');
    expect(screen.getByText(/· Email · Interview invite · not sent$/)).toBeInTheDocument();
    expect(screen.getByText(/M · Office text · sending$/)).toBeInTheDocument();
    expect(screen.getByText(/· Text · Job offer · uncertain, may have been delivered$/)).toBeInTheDocument();
    expect(screen.queryByText(/deferred|stale|handoff/)).not.toBeInTheDocument();
  });

  it('names the two text-thread message kinds, never the stored stage key', async () => {
    await openDetailWith({
      comms_history: [
        { id: 'm-1', at: '2026-11-05T17:53:22Z', stage: 'owner_reply', channel: 'sms', outcome: 'sent', body: 'See you at 2' },
        { id: 'm-2', at: '2026-11-05T17:53:48Z', stage: 'applicant_reply', channel: 'sms', outcome: 'received', body: 'Sounds good' },
      ],
    });

    // When and what: a text names its channel in its own name, and one that went out or came in says no more.
    expect(await screen.findByText(/M · Applicant text$/)).toBeInTheDocument();
    expect(screen.getByText(/M · Office text$/)).toBeInTheDocument();
    expect(screen.queryByText(/sms|· sent|· received|Text ·/)).not.toBeInTheDocument();
    expect(screen.queryByText(/applicant_reply|owner_reply/)).not.toBeInTheDocument();
  });

  it('names the job offer messages, the automatic reminder included, never the stored stage key', async () => {
    await openDetailWith({
      comms_history: [
        { id: 'm-1', at: '2026-11-05T17:53:22Z', stage: 'offer_sent', channel: 'sms', outcome: 'sent' },
        { id: 'm-2', at: '2026-11-07T17:54:00Z', stage: 'offer_reminder', channel: 'email', outcome: 'sent' },
      ],
    });

    expect(await screen.findByText(/M · Text · Job offer$/)).toBeInTheDocument();
    expect(screen.getByText(/M · Email · Job offer reminder$/)).toBeInTheDocument();
    expect(screen.queryByText(/offer_sent|offer_reminder/)).not.toBeInTheDocument();
  });
});

describe('RecruitingPage — the same person\'s other records (same phone number)', () => {
  const OTHER = { id: 'app-2', status: 'new', name: 'Jordan L', origin: 'phone_call', created_at: '2026-09-04T18:31:00Z' };

  function fetchWithTwoRecords() {
    const base = buildFetchMock();
    return vi.fn((url, options = {}) => {
      if (url.endsWith('/admin/careers/app-1')) {
        return Promise.resolve(apiResponse({ application: detailFixture(), reply_media: {}, same_phone: [OTHER] }));
      }
      if (url.endsWith('/admin/careers/app-2')) {
        return Promise.resolve(apiResponse({
          application: detailFixture({ id: 'app-2', contact_snapshot: { name: 'Jordan L', phone: '9415551234' }, answers: {}, ai_score: null, ai_recommendation: null }),
          reply_media: {},
          same_phone: [{ id: 'app-1', status: 'new', name: 'Jordan Lee', origin: 'web_form', created_at: '2026-09-10T12:00:00Z' }],
        }));
      }
      return base(url, options);
    });
  }

  it('names the other record with its stage, origin and date, and Open loads that record in the same dialog', async () => {
    const fetchMock = fetchWithTwoRecords();
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));

    expect(await screen.findByText('Same phone number')).toBeInTheDocument();
    expect(screen.getByText('Jordan L · New · Phone call · Sep 4')).toBeInTheDocument();
    expect(screen.queryByText(/more than one record/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open the New record of Jordan L' }));

    // The dialog now shows the phone-call record, which names the form record back.
    expect(await screen.findByRole('heading', { name: 'Jordan L' })).toBeInTheDocument();
    expect(screen.getByText('Jordan Lee · New · Online form · Sep 10')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/admin/careers/app-2'))).toHaveLength(1);
  });

  it('reads the applicant again after a contact save, so the same-phone block follows the new phone', async () => {
    const base = fetchWithTwoRecords();
    let saved = false;
    const fetchMock = vi.fn((url, options = {}) => {
      if (url.endsWith('/admin/careers/app-1/contact')) {
        saved = true;
        return Promise.resolve(apiResponse({ application: detailFixture({ contact_snapshot: { name: 'Jordan Lee', phone: '9415550000' } }) }));
      }
      // The read in place after the save: the new phone has no other record.
      if (saved && url.endsWith('/admin/careers/app-1?peek=1')) {
        return Promise.resolve(apiResponse({ application: detailFixture({ contact_snapshot: { name: 'Jordan Lee', phone: '9415550000' } }), reply_media: {}, same_phone: [] }));
      }
      return base(url, options);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    expect(await screen.findByText('Same phone number')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '9415550000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByText('Same phone number')).not.toBeInTheDocument());
    // In place: one more read of this applicant, marked as a peek, and the dialog stays open on them.
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/admin/careers/app-1?peek=1'))).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Jordan Lee' })).toBeInTheDocument();
  });

  it('shows no block for an applicant with one record', async () => {
    vi.stubGlobal('fetch', buildFetchMock());

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));

    await screen.findByRole('heading', { name: 'Jordan Lee' });
    expect(screen.queryByText('Same phone number')).not.toBeInTheDocument();
  });

  it('ignores a late rescreen or contact-save response after closing or switching applicants', async () => {
    let resolveRescreen;
    let resolveContact;
    const base = fetchWithTwoRecords();
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url.endsWith('/admin/careers/app-1/rescreen') && options.method === 'POST') {
        return new Promise((resolve) => { resolveRescreen = resolve; });
      }
      if (url.endsWith('/admin/careers/app-1/contact') && options.method === 'PATCH') {
        return new Promise((resolve) => { resolveContact = resolve; });
      }
      return base(url, options);
    }));

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    await screen.findByRole('heading', { name: 'Jordan Lee' });

    // Start AI re-screen, then switch to applicant 2 before it settles.
    fireEvent.click(screen.getByRole('button', { name: 'Screen' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open the New record of Jordan L' }));
    expect(await screen.findByRole('heading', { name: 'Jordan L' })).toBeInTheDocument();

    resolveRescreen(apiResponse({
      application: detailFixture({ ai_score: 91, ai_recommendation: 'strong_fit' }),
    }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Jordan L' })).toBeInTheDocument();
    });
    expect(screen.queryByRole('heading', { name: 'Jordan Lee' })).not.toBeInTheDocument();

    // Open applicant 1, start contact save, close the dialog before it settles.
    fireEvent.click(screen.getByRole('button', { name: 'Open the New record of Jordan Lee' }));
    await screen.findByRole('heading', { name: 'Jordan Lee' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Jordan Lee' })).not.toBeInTheDocument();
    });

    resolveContact(apiResponse({
      application: detailFixture({ contact_snapshot: { name: 'Jordan Lee Updated', phone: '9415551234', email: 'jordan@example.com' } }),
    }));
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: /Jordan Lee/ })).not.toBeInTheDocument();
    });
  });
});

describe('inviteDelivered', () => {
  it('is true only for a sent/uncertain/handoff interview_invite entry, never for a minted token alone', () => {
    expect(inviteDelivered({ interview_url: 'https://x/y', comms_history: [] })).toBe(false);
    expect(inviteDelivered({ comms_history: [{ stage: 'interview_invite', outcome: 'blocked' }] })).toBe(false);
    expect(inviteDelivered({ comms_history: [{ stage: 'application_received', outcome: 'sent' }] })).toBe(false);
    for (const outcome of ['sent', 'uncertain', 'handoff']) {
      expect(inviteDelivered({ comms_history: [{ stage: 'interview_invite', outcome }] })).toBe(true);
    }
  });
});

describe('RecruitingPage — triage flags and untouched banner', () => {
  it('renders untouched >3d banner, triage badges, and capped score note', async () => {
    const detail = detailFixture({
      contact_snapshot: { name: 'Alex Sample', phone: '9415550199', email: 'alex@example.com', city: 'Miami' },
      ai_score: 65,
      ai_recommendation: 'possible',
      ai_screen: { score: 65, raw_score: 88, score_cap: 65, recommendation: 'possible', summary: 'Experienced tech.' },
      triage_flags: [
        { code: 'driving_issues', label: 'Driving issues disclosed', severity: 'warn' },
        { code: 'outside_swfl', label: 'Outside SWFL (Miami)', severity: 'warn' },
      ],
    });
    vi.stubGlobal('fetch', vi.fn((url) => {
      if (url.includes('/admin/careers?status=')) {
        return Promise.resolve(apiResponse({
          applications: [{
            id: 'app-1',
            role: 'technician',
            status: 'new',
            contact_snapshot: detail.contact_snapshot,
            ai_score: 65,
            ai_recommendation: 'possible',
            triage_flags: detail.triage_flags,
            created_at: '2026-11-30T12:00:00Z',
          }],
          counts: { new: 1 },
          untouched_over_3d: 4,
        }));
      }
      if (url.endsWith('/admin/careers/app-1')) return Promise.resolve(apiResponse({ application: detail }));
      return Promise.resolve(apiResponse({}));
    }));

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    expect(await screen.findByText('4 new applications untouched over 3 days')).toBeInTheDocument();
    expect(screen.getByText('Driving issues disclosed')).toBeInTheDocument();
    expect(screen.getByText('Outside SWFL (Miami)')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Alex Sample'));
    expect(await screen.findByText('Capped from 88')).toBeInTheDocument();
    // The owner's wording for the screen stays beside the score, word for word.
    expect(screen.getByText('AI screen, ranking assist only')).toBeInTheDocument();
  });

  it('clears active search when clicking Open on the untouched line from another tab or filtered New queue', async () => {
    const fetchMock = vi.fn((url) => {
      if (url.includes('/admin/careers?status=')) {
        const hasQ = url.includes('q=nobody');
        return Promise.resolve(apiResponse({
          applications: hasQ ? [] : [{
            id: 'app-1',
            role: 'technician',
            status: 'new',
            contact_snapshot: { name: 'Alex Sample', phone: '9415550199', email: 'alex@example.com' },
            ai_score: 88,
            ai_recommendation: 'strong_fit',
            triage_flags: [],
            created_at: '2026-11-30T12:00:00Z',
          }],
          counts: { new: 2, reviewed: 1 },
          untouched_over_3d: 2,
        }));
      }
      return Promise.resolve(apiResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    expect(await screen.findByText('2 new applications untouched over 3 days')).toBeInTheDocument();

    // Switch to Reviewed and apply a search query that matches nothing.
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Application status' })).getByRole('button', { name: /Reviewed/ }));
    const searchBox = screen.getByLabelText('Search applicants');
    fireEvent.change(searchBox, { target: { value: 'nobody' } });
    fireEvent.submit(searchBox.closest('form'));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => u.includes('status=reviewed') && u.includes('q=nobody'))).toBe(true);
    });

    // Open returns to New AND clears the search so the untouched applicants appear.
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText('Alex Sample')).toBeInTheDocument();
    expect(searchBox).toHaveValue('');
    const lastListUrl = [...fetchMock.mock.calls].reverse().find(([u]) => u.includes('/admin/careers?'))[0];
    expect(lastListUrl).toContain('status=new');
    expect(lastListUrl).not.toContain('q=');

    // On the New tab itself, an active search still shows Open so the untouched applicants stay reachable.
    fireEvent.change(searchBox, { target: { value: 'nobody' } });
    fireEvent.submit(searchBox.closest('form'));
    expect(await screen.findByRole('button', { name: 'Open' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText('Alex Sample')).toBeInTheDocument();
    expect(searchBox).toHaveValue('');
  });
});

describe('RecruitingPage — pre-hire verification checklist', () => {
  it('renders public lookup links and saves pre-hire checks via PATCH', async () => {
    let savedPatch = null;
    const detail = detailFixture({
      contact_snapshot: { name: 'Alex Sample', phone: '9415550199', email: 'alex@example.com', city: 'Sarasota' },
      prehire_checks: {
        part2_signed: { done: false, checked_at: null, initials: null, note: null },
        fdle_reviewed: { done: false, checked_at: null, initials: null, note: null },
        mvr_insurer_approved: { done: false, checked_at: null, initials: null, note: null },
        references_called: { done: false, checked_at: null, initials: null, note: null },
        interview_completed: { done: false, checked_at: null, initials: null, note: null },
      },
    });
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const method = options.method || 'GET';
      if (url.includes('/admin/careers?status=')) {
        return Promise.resolve(apiResponse({
          applications: [{ id: 'app-1', role: 'technician', status: 'new', contact_snapshot: detail.contact_snapshot, ai_score: 80, ai_recommendation: 'strong', created_at: '2026-11-30T12:00:00Z' }],
          counts: { new: 1 },
        }));
      }
      if (url.endsWith('/admin/careers/app-1/prehire-checks') && method === 'PATCH') {
        savedPatch = JSON.parse(options.body);
        return Promise.resolve(apiResponse({
          application: { ...detail, prehire_checks: { ...detail.prehire_checks, fdle_reviewed: { done: true, checked_at: '2026-12-15T14:00:00Z', initials: null, note: null } } },
        }));
      }
      if (url.endsWith('/admin/careers/app-1')) return Promise.resolve(apiResponse({ application: detail }));
      return Promise.resolve(apiResponse({}));
    }));

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Alex Sample'));
    // No count until a check is ticked.
    expect(await screen.findByRole('heading', { name: 'Pre-hire verification' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'FDACS licenses' })).toHaveAttribute('href', 'https://aeslicensing.fdacs.gov/');
    expect(screen.getByRole('link', { name: 'NSOPW sex offender' })).toHaveAttribute('href', 'https://www.nsopw.gov/');

    fireEvent.click(screen.getByLabelText('FDLE Florida criminal check reviewed ($25)'));
    await waitFor(() => expect(savedPatch).toMatchObject({ key: 'fdle_reviewed', done: true }));
    expect(await screen.findByRole('heading', { name: 'Pre-hire verification · 1 of 5' })).toBeInTheDocument();
  });

  it('buildPart2ConsentHtml escapes applicant names and includes F.S. 768.096(1)(c)-(d) + DPPA wording', () => {
    const html = buildPart2ConsentHtml('<script>alert(1)</script> Jane & Bob', 'Dec 15, 2026');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Jane &amp; Bob');
    expect(html).toContain('768.096(1)(c)');
    expect(html).toContain('intentional tort');
    expect(html).toContain('768.096(1)(d)');
    expect(html).toContain('18 U.S.C.');
  });

  it('opens Part 2 print tab without false popup error when noopener returns null and serializes concurrent checklist saves', async () => {
    const patchCalls = [];
    let resolveFirst;
    const baseChecks = {
      part2_signed: { done: false, checked_at: null, initials: null, note: null },
      fdle_reviewed: { done: false, checked_at: null, initials: null, note: null },
      mvr_insurer_approved: { done: false, checked_at: null, initials: null, note: null },
      references_called: { done: false, checked_at: null, initials: null, note: null },
      interview_completed: { done: false, checked_at: null, initials: null, note: null },
    };
    const detail = detailFixture({
      contact_snapshot: { name: 'Alex Sample', phone: '9415550199', email: 'alex@example.com', city: 'Sarasota' },
      prehire_checks: baseChecks,
    });
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const method = options.method || 'GET';
      if (url.includes('/admin/careers?status=')) {
        return Promise.resolve(apiResponse({
          applications: [{ id: 'app-1', role: 'technician', status: 'new', contact_snapshot: detail.contact_snapshot, ai_score: 80, ai_recommendation: 'strong', created_at: '2026-11-30T12:00:00Z' }],
          counts: { new: 1 },
        }));
      }
      if (url.endsWith('/admin/careers/app-1/prehire-checks') && method === 'PATCH') {
        const body = JSON.parse(options.body);
        patchCalls.push(body);
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      if (url.endsWith('/admin/careers/app-1')) return Promise.resolve(apiResponse({ application: detail }));
      return Promise.resolve(apiResponse({}));
    }));

    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:part2-test');
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
      fireEvent.click(await screen.findByText('Alex Sample'));
      expect(await screen.findByRole('heading', { name: 'Pre-hire verification' })).toBeInTheDocument();

      // Clicking Part 2 + MVR form when window.open returns null (noopener) must not show a popup error.
      fireEvent.click(screen.getByRole('button', { name: /Part 2 \+ MVR form/ }));
      expect(openSpy).toHaveBeenCalledWith('blob:part2-test', '_blank', 'noopener,noreferrer');
      expect(screen.queryByText(/Allow pop-ups/i)).not.toBeInTheDocument();

      // Checking one item disables the rest so no concurrent overlapping PATCH fires.
      const fdleBox = screen.getByLabelText('FDLE Florida criminal check reviewed ($25)');
      const refBox = screen.getByLabelText('Two former-employer / reference calls logged');
      fireEvent.click(fdleBox);
      await waitFor(() => expect(refBox).toBeDisabled());
      fireEvent.click(refBox);
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]).toMatchObject({ key: 'fdle_reviewed', done: true });

      resolveFirst(apiResponse({
        application: {
          ...detail,
          prehire_checks: { ...baseChecks, fdle_reviewed: { done: true, checked_at: '2026-12-15T14:00:00Z', initials: null, note: null } },
        },
      }));
      expect(await screen.findByRole('heading', { name: 'Pre-hire verification · 1 of 5' })).toBeInTheDocument();
      await waitFor(() => expect(refBox).not.toBeDisabled());
    } finally {
      openSpy.mockRestore();
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });

  it('closing a pre-hire note without Save drops what was typed, so a later tick does not save it', async () => {
    const patches = [];
    const blank = { done: false, checked_at: null, initials: null, note: null };
    const detail = detailFixture({ prehire_checks: { part2_signed: blank, fdle_reviewed: blank, mvr_insurer_approved: blank, references_called: blank, interview_completed: blank } });
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url.endsWith('/admin/careers/app-1/prehire-checks')) {
        patches.push(JSON.parse(options.body));
        return Promise.resolve(apiResponse({ application: detail }));
      }
      if (url.endsWith('/admin/careers/app-1')) return Promise.resolve(apiResponse({ application: detail }));
      return base(url, options);
    }));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Jordan Lee'));
    const row = (await screen.findByLabelText('FDLE Florida criminal check reviewed ($25)')).closest('li');
    fireEvent.click(within(row).getByRole('button', { name: 'Note' }));
    fireEvent.change(within(row).getByLabelText(/note$/), { target: { value: 'Typed, then thrown away' } });
    fireEvent.click(within(row).getByRole('button', { name: 'Close' }));
    fireEvent.click(within(row).getByRole('checkbox'));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ key: 'fdle_reviewed', done: true, initials: '', note: '' });
  });
});

describe('RecruitingPage — search and the list', () => {
  it('searches as the words are typed, in one box with no filter button, role filter or Search button', async () => {
    vi.stubGlobal('innerWidth', 390);
    const fetchMock = buildFetchMock();
    vi.stubGlobal('fetch', fetchMock);

    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    await screen.findByText('Jordan Lee');
    expect(screen.queryByRole('button', { name: /Filters/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Filter by role' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Search' })).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByRole('navigation', { name: 'Application status' })).getByRole('button', { name: /Reviewed/ }));
    const search = screen.getByRole('searchbox', { name: 'Search applicants' });
    const lastList = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/admin/careers?')).at(-1);
    // No press: the list asks for the typed words after a short pause, and keeps the stage.
    fireEvent.change(search, { target: { value: 'Jordan' } });
    await waitFor(() => expect(lastList()).toContain('q=Jordan'));
    expect(lastList()).toContain('status=reviewed');
    expect(lastList()).not.toContain('role=');

    // An emptied box drops the search.
    fireEvent.change(search, { target: { value: '' } });
    await waitFor(() => expect(lastList()).not.toContain('q='));
    expect(lastList()).toContain('status=reviewed');
  });

  it('a row says the name, the rank, the day applied and only what is unusual about the record', async () => {
    const row = (id, name, extra) => ({
      id, role: 'technician', status: 'new', origin: 'web_form', language: 'en', contact_snapshot: { name },
      ai_score: 91, ai_recommendation: 'strong', ai_summary: 'Three years on pest routes.', created_at: '2026-09-10T16:00:00Z', ...extra,
    });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(apiResponse({
      applications: [
        row('a', 'Jordan Lee'),
        row('b', 'Morgan Diaz', {
          role: 'sales', origin: 'phone_call', language: 'es', ai_score: null, ai_recommendation: null, ai_summary: null,
          interview_at: '2026-09-15T18:00:00Z', interview_mode: 'in_person',
        }),
      ],
      counts: { new: 5 },
    }))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);

    // The usual record: no role, no "Online form", no AI summary, no time of day.
    const usual = (await screen.findByText('Jordan Lee')).closest('button');
    expect(usual.textContent).toMatch(/^Jordan Lee\s*Strong\s*91\s*· Sep 10$/);
    const unusual = screen.getByText('Morgan Diaz').closest('button');
    expect(unusual.textContent).toMatch(/^Morgan Diaz\s*Unscored\s*· Sep 10 · In person Sep 15, 2:00 PM · Sales · Spanish · Phone call$/);
    // More rows than the page holds: one word, no count.
    expect(screen.getByRole('button', { name: 'Load' })).toBeInTheDocument();
  });

  it('says No matches when a search finds nobody', async () => {
    vi.stubGlobal('fetch', vi.fn((url) => Promise.resolve(apiResponse(
      String(url).includes('q=') ? { applications: [], counts: {} } : { applications: [{ id: 'app-1', role: 'technician', status: 'new', contact_snapshot: { name: 'Jordan Lee' }, created_at: '2026-09-10T12:00:00Z' }], counts: { new: 1 } },
    ))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    await screen.findByText('Jordan Lee');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search applicants' }), { target: { value: 'zzzz' } });
    expect(await screen.findByText('No matches')).toBeInTheDocument();
  });

  it('keeps the rows on screen, held, while a search reloads the stage, so the list does not jump at every word', async () => {
    const row = (name) => ({ id: name, role: 'technician', status: 'new', contact_snapshot: { name }, created_at: '2026-09-10T12:00:00Z' });
    let answerSearch;
    vi.stubGlobal('fetch', vi.fn((url) => (String(url).includes('q=')
      ? new Promise((resolve) => { answerSearch = () => resolve(apiResponse({ applications: [row('Morgan Diaz')], counts: { new: 1 } })); })
      : Promise.resolve(apiResponse({ applications: [row('Jordan Lee')], counts: { new: 1 } })))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    await screen.findByText('Jordan Lee');

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search applicants' }), { target: { value: 'diaz' } });
    await waitFor(() => expect(answerSearch).toBeDefined());
    // The earlier row stays where it was and cannot be opened until the answer is in.
    expect(screen.queryByText('Loading applications…')).not.toBeInTheDocument();
    expect(screen.getByText('Jordan Lee').closest('fieldset')).toBeDisabled();

    answerSearch();
    expect(await screen.findByText('Morgan Diaz')).toBeInTheDocument();
    expect(screen.queryByText('Jordan Lee')).not.toBeInTheDocument();
    expect(screen.getByText('Morgan Diaz').closest('fieldset')).toBeEnabled();
  });

  it('reads the list again from the top when the next page hands back a listed row, so nobody is listed twice', async () => {
    const row = (n) => ({ id: `app-${n}`, role: 'technician', status: 'new', contact_snapshot: { name: `Applicant ${n}` }, created_at: '2026-09-10T12:00:00Z' });
    let moved = false;
    vi.stubGlobal('fetch', vi.fn((url) => {
      // Applicant 0 arrives on top after the first read: the second page then starts with a row already listed.
      if (String(url).includes('offset=2')) { moved = true; return Promise.resolve(apiResponse({ applications: [row(2), row(3)], counts: { new: 4 } })); }
      return Promise.resolve(apiResponse(moved
        ? { applications: [row(0), row(1), row(2), row(3)], counts: { new: 4 } }
        : { applications: [row(1), row(2)], counts: { new: 3 } }));
    }));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    await screen.findByText('Applicant 1');
    fireEvent.click(screen.getByRole('button', { name: /^Load/ }));
    expect(await screen.findByText('Applicant 0')).toBeInTheDocument();
    for (const n of [1, 2, 3]) expect(screen.getAllByText(`Applicant ${n}`)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^Load/ })).not.toBeInTheDocument();
  });

  it('a search that fails shows the error with Retry, never the rows of the search before it', async () => {
    let fail = false;
    const base = buildFetchMock();
    vi.stubGlobal('fetch', vi.fn((url, options) => (fail && String(url).includes('q=')
      ? Promise.resolve({ ok: false, status: 500, clone: () => ({ json: async () => ({ error: 'Failed to load applications' }) }) })
      : base(url, options))));
    render(<MemoryRouter><RecruitingPage /></MemoryRouter>);
    await screen.findByText('Jordan Lee');
    fail = true;
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search applicants' }), { target: { value: 'lee' } });
    expect(await screen.findByText('Failed to load applications')).toBeInTheDocument();
    expect(screen.queryByText('Jordan Lee')).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Jordan Lee')).toBeInTheDocument();
  });
});
