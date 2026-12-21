// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/admin-fetch', () => ({
  adminFetch: vi.fn(),
}));

import { adminFetch } from '../../utils/admin-fetch';
import { SmsCustomerContextStrip, SmsInlinePendingDrafts } from './SmsThreadAssistPanels';

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  adminFetch.mockReset();
  adminFetch.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SmsCustomerContextStrip', () => {
  it('renders a compact one-line next visit and open quote summary', () => {
    render(
      <SmsCustomerContextStrip
        threadContext={{
          nextVisit: {
            id: 'svc-1',
            scheduledDate: '2026-12-04',
            windowStart: '09:00',
            windowEnd: '09:45',
            serviceType: 'Quarterly Pest',
          },
          openQuote: {
            id: 'est-1',
            status: 'sent',
            monthlyTotal: 59,
            onetimeTotal: 0,
          },
        }}
      />,
    );
    const strip = screen.getByTestId('sms-context-strip');
    expect(strip).toHaveTextContent('Next visit: Fri, Dec 4, 9:00–11:00 AM, Quarterly Pest');
    expect(strip).toHaveTextContent('Open quote: Sent $59/mo');
  });

  it('renders nothing when neither next visit nor open quote exists', () => {
    render(<SmsCustomerContextStrip threadContext={{ nextVisit: null, openQuote: null }} />);
    expect(screen.queryByTestId('sms-context-strip')).toBeNull();
  });
});

describe('SmsInlinePendingDrafts', () => {
  it('hides Revise on gauge photo_triage drafts and approves or dismisses via /admin/drafts endpoints', async () => {
    const onActioned = vi.fn();
    render(
      <SmsInlinePendingDrafts
        drafts={[
          {
            id: 'd-photo',
            intent: 'photo_triage',
            draftResponse: 'Thanks for sending the lawn photo.',
            contextSummary: 'Lawn fungicide add-on: $85/application (not quoted in SMS).',
            recipientPhone: '+19415550101',
            flags: { gauge_version: 'v1', assessment_type: 'lawn', assessment_id: 'a-9' },
          },
        ]}
        fromNumber="+19412973334"
        onActioned={onActioned}
      />,
    );

    expect(screen.getByText('Photo triage draft')).toBeInTheDocument();
    expect(screen.getByTestId('sms-inline-draft-context')).toHaveTextContent('Lawn fungicide add-on: $85/application');
    expect(screen.getByRole('link', { name: 'View assessment' })).toHaveAttribute('href', '/admin/lawn-assessments?open=lawn%3Aa-9');
    expect(screen.queryByRole('button', { name: 'Revise' })).toBeNull();

    const approveBtn = screen.getByRole('button', { name: 'Approve & send' });
    expect(approveBtn.className).not.toContain('rounded-full');
    expect(approveBtn.querySelector('svg')).toBeNull();
    const dismissBtn = screen.getByRole('button', { name: 'Dismiss' });
    expect(dismissBtn.className).not.toContain('#C8312F');

    fireEvent.click(approveBtn);
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    });
    expect(adminFetch).not.toHaveBeenCalled();
    fireEvent.click(approveBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/drafts/d-photo/approve', {
      method: 'PUT',
      body: JSON.stringify({ fromNumber: '+19412973334' }),
    }));
    expect(onActioned).toHaveBeenCalledWith('d-photo', 'sent');
  });

  it('supports inline revise and dismiss on estimate_clarify drafts', async () => {
    const onActioned = vi.fn();
    render(
      <SmsInlinePendingDrafts
        drafts={[
          {
            id: 'd-clarify',
            intent: 'estimate_clarify',
            draftResponse: 'Do you have a pool cage around the lanai?',
            recipientPhone: '+19415550102',
            flags: {},
          },
        ]}
        fromNumber="+19412973334"
        onActioned={onActioned}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Revise' }));
    fireEvent.change(screen.getByLabelText('Revise draft message'), {
      target: { value: 'Quick check: is there a screen cage on the lanai?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send revised' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    });
    expect(adminFetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send revised' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/drafts/d-clarify/revise', {
      method: 'PUT',
      body: JSON.stringify({
        revisedResponse: 'Quick check: is there a screen cage on the lanai?',
        fromNumber: '+19412973334',
      }),
    }));
    expect(onActioned).toHaveBeenCalledWith('d-clarify', 'sent');
  });

  it('dismisses without sending when confirmed', async () => {
    const onActioned = vi.fn();
    render(
      <SmsInlinePendingDrafts
        drafts={[
          {
            id: 'd-dismiss',
            intent: 'estimate_clarify',
            draftResponse: 'Confirming gate code?',
            recipientPhone: '+19415550103',
            flags: {},
          },
        ]}
        onActioned={onActioned}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    });
    expect(adminFetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss draft' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/drafts/d-dismiss/reject', { method: 'PUT' }));
    expect(onActioned).toHaveBeenCalledWith('d-dismiss', 'rejected');
  });

  it('requests a live refresh instead of dropping the card on a 409 repriced conflict and keeps the alert visible', async () => {
    const conflictErr = Object.assign(new Error('Pricing updated. Review the refreshed draft and approve again.'), {
      status: 409,
    });
    adminFetch.mockRejectedValueOnce(conflictErr);
    const onActioned = vi.fn();
    render(
      <SmsInlinePendingDrafts
        drafts={[
          {
            id: 'd-reprice',
            intent: 'photo_triage',
            draftResponse: 'Old price draft',
            recipientPhone: '+19415550104',
            flags: { gauge_version: 'v1' },
          },
        ]}
        onActioned={onActioned}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Approve & send' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    });
    expect(adminFetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Pricing updated.');
    expect(onActioned).toHaveBeenCalledWith('d-reprice', 'refresh');
    expect(screen.getByTestId('sms-inline-draft')).toBeInTheDocument();
  });

  it('excludes a draft already loaded in the composer so it cannot be double-actioned inline', () => {
    render(
      <SmsInlinePendingDrafts
        drafts={[
          {
            id: 'd-loaded',
            intent: 'photo_triage',
            draftResponse: 'Loaded in composer already.',
            recipientPhone: '+19415550105',
            flags: { gauge_version: 'v1' },
          },
          {
            id: 'd-other',
            intent: 'estimate_clarify',
            draftResponse: 'Separate pending draft.',
            recipientPhone: '+19415550105',
            flags: {},
          },
        ]}
        loadedMessageDraft={{ id: 'd-loaded' }}
        onActioned={vi.fn()}
      />,
    );

    expect(screen.queryByText('Loaded in composer already.')).toBeNull();
    expect(screen.getByText('Separate pending draft.')).toBeInTheDocument();
  });
});

it('keeps the same pending draft on refresh and drops the question on edits or tab changes', async () => {
  const draft = { id: 'sample', recipientPhone: '+15555550101', draftResponse: 'Sample text' };
  const panel = (row, hidden = false) => (
    <div hidden={hidden}><SmsInlinePendingDrafts drafts={[row]} /></div>
  );
  const view = render(panel(draft));
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Approve & send' }));
  open();
  view.rerender(panel({ ...draft, draftResponse: 'Changed text' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  view.rerender(panel(draft));
  open();
  view.rerender(panel({ ...draft }, true));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(adminFetch).not.toHaveBeenCalled();
  view.rerender(panel(draft));
  open();
  view.rerender(panel({ ...draft }));
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
});

it('drops pending approval on a price-only refresh', () => {
  const panel = (price) => <SmsInlinePendingDrafts drafts={[{
    id: 'sample', recipientPhone: '+15555550101', draftResponse: 'Same text',
    contextSummary: `Sample offer: $${price} per application`,
  }]} />;
  const view = render(panel(85));
  fireEvent.click(screen.getByRole('button', { name: 'Approve & send' }));
  expect(screen.getByRole('dialog')).toBeVisible();
  view.rerender(panel(95));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(adminFetch).not.toHaveBeenCalled();
});
